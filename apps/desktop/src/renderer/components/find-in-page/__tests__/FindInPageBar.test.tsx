// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MATCH_HIGHLIGHT_NAME = 'cindy-find-in-page-match';
const ACTIVE_HIGHLIGHT_NAME = 'cindy-find-in-page-active';

const mocks = vi.hoisted(() => ({
  shortcutHandler: null as ((event: KeyboardEvent) => boolean) | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: (_id: string, handler: (event: KeyboardEvent) => boolean) => {
    mocks.shortcutHandler = handler;
  },
}));

vi.mock('@/components/find-in-page/findInPageOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('../findInPageOwnership')>(),
  isFindInPageClaimed: () => false,
}));

import { FindInPageBar } from '../FindInPageBar';
import { isPageTextAccessActive, PAGE_TEXT_NAVIGATION_EVENT } from '@/lib/pageTextAccess';

class MockHighlight {
  priority = 0;
  readonly ranges: AbstractRange[];

  constructor(...ranges: AbstractRange[]) {
    this.ranges = [...ranges];
  }

  add(range: AbstractRange) {
    this.ranges.push(range);
    return this;
  }
}

let highlights: Map<string, MockHighlight>;

async function openFindBar(page?: HTMLElement): Promise<HTMLInputElement> {
  if (page) document.body.append(page);
  render(<FindInPageBar />);
  await act(async () => {
    expect(mocks.shortcutHandler?.(new KeyboardEvent('keydown'))).toBe(true);
    await Promise.resolve();
  });
  return screen.getByRole('searchbox') as HTMLInputElement;
}

function getHighlight(name: string): MockHighlight | undefined {
  return highlights.get(name);
}

describe('FindInPageBar', () => {
  it('searches only the foreground document and closes search before its preview', async () => {
    const page = document.createElement('main');
    page.textContent = 'apple in the covered chat';
    const card = document.createElement('section');
    card.dataset.textLightboxCard = '';
    card.dataset.textLightboxSearchHost = '';
    const content = document.createElement('article');
    content.dataset.textLightboxSearchRoot = '';
    content.textContent = 'apple apple';
    card.append(content);
    page.append(card);
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'apple' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(card.contains(input)).toBe(true);
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.every(
      range => content.contains(range.startContainer),
    )).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('1/2')).toBeTruthy();

    const previewEscape = vi.fn();
    document.addEventListener('keydown', previewEscape);
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('searchbox')).toBe(input);
    expect(previewEscape).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape', repeat: true });
    expect(screen.getByRole('searchbox')).toBe(input);
    expect(previewEscape).not.toHaveBeenCalled();
    fireEvent.keyUp(input, { key: 'Escape' });
    fireEvent.keyDown(content, { key: 'Escape' });
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(previewEscape).not.toHaveBeenCalled();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();
    fireEvent.keyDown(content, { key: 'Escape' });
    expect(previewEscape).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', previewEscape);
  });


  it.each(['previous', 'next', 'close'])(
    'closes ordinary page search on Escape with the %s button focused',
    async (button) => {
      const page = document.createElement('main');
      page.textContent = 'apple apple';
      const input = await openFindBar(page);
      fireEvent.change(input, { target: { value: 'apple' } });
      const target = screen.getByRole('button', { name: 'findInPage.' + button });
      target.focus();
      expect(document.activeElement).toBe(target);
      fireEvent.keyDown(target, { key: 'Escape' });
      expect(screen.queryByRole('searchbox')).toBeNull();
    },
  );

  it('leaves Escape available to composition, a covering lightbox and targets outside the ordinary bar', async () => {
    const page = document.createElement('main');
    page.textContent = 'apple apple';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'apple' } });
    const next = screen.getByRole('button', { name: 'findInPage.next' });
    next.focus();
    expect(fireEvent.keyDown(next, { key: 'Escape', isComposing: true, keyCode: 229 })).toBe(true);
    expect(screen.getByRole('searchbox')).toBe(input);
    expect(fireEvent.keyDown(page, { key: 'Escape' })).toBe(true);
    expect(screen.getByRole('searchbox')).toBe(input);

    const overlay = document.createElement('section');
    overlay.dataset.lightboxLayer = '';
    document.body.append(overlay);
    expect(fireEvent.keyDown(next, { key: 'Escape' })).toBe(true);
    expect(screen.getByRole('searchbox')).toBe(input);
    overlay.remove();
  });

  it('lets the preview exit fullscreen before closing its search bar', async () => {
    const page = document.createElement('main');
    const preview = document.createElement('section');
    preview.dataset.textLightboxCard = '';
    preview.dataset.textLightboxSearchHost = '';
    const content = document.createElement('article');
    content.dataset.textLightboxSearchRoot = '';
    content.textContent = 'apple apple';
    preview.append(content);
    page.append(preview);

    let fullscreen: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true, get: () => fullscreen,
    });
    const exitFullscreen = vi.fn(async () => {
      fullscreen = null;
      fireEvent(document, new Event('fullscreenchange'));
    });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
    try {
      const input = await openFindBar(page);
      fireEvent.change(input, { target: { value: 'apple' } });
      const next = screen.getByRole('button', { name: 'findInPage.next' });
      next.focus();

      fullscreen = content;
      fireEvent(document, new Event('fullscreenchange'));
      fireEvent.keyDown(next, { key: 'Escape' });
      expect(exitFullscreen).toHaveBeenCalledOnce();
      expect(screen.getByRole('searchbox')).toBe(input);
      fireEvent.keyUp(next, { key: 'Escape' });
      fireEvent.keyDown(next, { key: 'Escape' });
      expect(screen.queryByRole('searchbox')).toBeNull();
      expect(exitFullscreen).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
      Reflect.deleteProperty(document, 'exitFullscreen');
    }
  });

  it('retargets an already open search when a preview opens and clears it on dismissal', async () => {
    const page = document.createElement('main');
    page.textContent = 'background apple';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'apple' } });
    const card = document.createElement('section');
    card.dataset.textLightboxCard = '';
    card.dataset.textLightboxSearchHost = '';
    const content = document.createElement('article');
    content.dataset.textLightboxSearchRoot = '';
    content.textContent = 'document pear';
    card.append(content);
    await act(async () => { document.body.append(card); });
    expect(card.contains(screen.getByRole('searchbox'))).toBe(true);
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();
    expect(isPageTextAccessActive()).toBe(false);
    await act(async () => { card.remove(); });
    expect(screen.queryByRole('searchbox')).toBeNull();
    await act(async () => { mocks.shortcutHandler?.(new KeyboardEvent('keydown')); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'apple' } });
    expect(screen.getByText('1/1')).toBeTruthy();
  });

  it('lets the owning message scroller coordinate a match jump', async () => {
    const page = document.createElement('main');
    page.textContent = 'owned search target';
    const navigate = vi.fn((event: Event) => {
      expect((event as CustomEvent<Range>).detail.toString()).toBe('search target');
      event.preventDefault();
    });
    page.addEventListener(PAGE_TEXT_NAVIGATION_EVENT, navigate);
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'search target' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    expect(navigate).toHaveBeenCalled();
  });

  it('can match text across an inline group mention but stops at line breaks', async () => {
    const page = document.createElement('main');
    page.innerHTML = '<p>请问 <span data-bot-group-mention="self"><strong>@Alex</strong></span> 明天见<br>下一行</p>';
    page.firstElementChild!.prepend(document.createTextNode('开头 '));
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '开头' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    fireEvent.change(input, { target: { value: '@Alex 明天见' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map(range => range.toString())).toEqual(['@Alex 明天见']);
    fireEvent.change(input, { target: { value: '明天见下一行' } });
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();
  });

  it('matches mentions inside split inline formatting while respecting barriers and hidden nodes', async () => {
    const page = document.createElement('main');
    page.innerHTML = [
      '<p><strong>before<br>hello </strong><span data-bot-group-mention="self" style="display:inline-block"><strong><em>@Alex</em></strong></span><strong> bye<br>after</strong></p>',
      '<p><strong>hi </strong><span data-bot-group-mention="plain"><strong>@Al</strong>ex</span> done</p>',
      '<p>see <code>code</code> <span data-bot-group-mention="plain">@Alex</span> <span class="katex">x</span> <span style="display:block">blk</span><span data-bot-group-mention="plain">@Sam</span></p>',
      '<p><span style="display:inline-block">badge</span><span data-bot-group-mention="plain">@Sam</span></p>',
      '<p>left <span hidden>secret</span><span data-bot-group-mention="plain">@Kai</span> ok<span hidden>tail</span></p>',
    ].join('');
    const input = await openFindBar(page);

    fireEvent.change(input, { target: { value: 'hello @Alex' } });
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map(range => range.toString())).toEqual(['hello @Alex']);
    fireEvent.change(input, { target: { value: '@Alex bye' } });
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map(range => range.toString())).toEqual(['@Alex bye']);
    fireEvent.change(input, { target: { value: 'hi @Alex done' } });
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map(range => range.toString())).toEqual(['hi @Alex done']);
    fireEvent.change(input, { target: { value: '@Kai ok' } });
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map(range => range.toString())).toEqual(['@Kai ok']);

    for (const blocked of ['beforehello', 'byeafter', 'afterhi', 'code @Alex', '@Alex x', 'blk@Sam', 'badge@Sam', 'left @Kai', 'secret']) {
      fireEvent.change(input, { target: { value: blocked } });
      expect(getHighlight(MATCH_HIGHLIGHT_NAME), blocked).toBeUndefined();
    }
  });

  it('requests full logical text only while open and releases on close or unmount', async () => {
    expect(isPageTextAccessActive()).toBe(false);
    await openFindBar();
    expect(isPageTextAccessActive()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.close' }));
    expect(isPageTextAccessActive()).toBe(false);
    await act(async () => { mocks.shortcutHandler?.(new KeyboardEvent('keydown')); });
    expect(isPageTextAccessActive()).toBe(true);
    cleanup();
    expect(isPageTextAccessActive()).toBe(false);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.shortcutHandler = null;
    highlights = new Map();
    vi.stubGlobal('Highlight', MockHighlight);
    vi.stubGlobal('CSS', {
      highlights: {
        set: vi.fn((name: string, highlight: MockHighlight) => highlights.set(name, highlight)),
        delete: vi.fn((name: string) => highlights.delete(name)),
      },
    });
  });

  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('searches visible page text without matching the query input or hidden content', async () => {
    const page = document.createElement('main');
    page.append('foo');
    const ariaHidden = document.createElement('span');
    ariaHidden.setAttribute('aria-hidden', 'true');
    ariaHidden.textContent = 'foo';
    page.append(ariaHidden);
    const cssHidden = document.createElement('span');
    cssHidden.style.display = 'none';
    cssHidden.textContent = 'foo';
    page.append(cssHidden);
    const script = document.createElement('script');
    script.textContent = '// foo';
    page.append(script);
    const select = document.createElement('select');
    const selectedOption = document.createElement('option');
    selectedOption.textContent = 'bar';
    selectedOption.selected = true;
    const unselectedOption = document.createElement('option');
    unselectedOption.textContent = 'foo';
    select.append(selectedOption, unselectedOption);
    page.append(select);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('foo');
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.priority).toBeGreaterThan(
      getHighlight(MATCH_HIGHLIGHT_NAME)!.priority,
    );
  });

  it('matches case-insensitively and keeps element-boundary matches explicit', async () => {
    const page = document.createElement('main');
    page.append('Foo foo 中文中文');
    const first = document.createElement('span');
    first.textContent = '中';
    const second = document.createElement('span');
    second.textContent = '文';
    page.append(first, second);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '中文' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      '中文',
      '中文',
    ]);
  });

  it('matches context-sensitive Greek sigma case-insensitively', async () => {
    const page = document.createElement('main');
    page.textContent = 'ΟΣ Σ';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'Σ' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      'Σ',
      'Σ',
    ]);
  });

  it('case-folds Greek final sigma in either the page or the query', async () => {
    const page = document.createElement('main');
    page.textContent = 'σ ς Σ';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'σ' } });

    expect(screen.getByText('1/3')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      'σ',
      'ς',
      'Σ',
    ]);
  });

  it('keeps ASCII case folding independent of the runtime locale', async () => {
    const localeLowerCaseSpy = vi
      .spyOn(String.prototype, 'toLocaleLowerCase')
      .mockImplementation(function (this: string) {
        return this.toLowerCase().replace(/i/g, 'ı');
      });
    const page = document.createElement('main');
    page.textContent = 'I';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'i' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(localeLowerCaseSpy).not.toHaveBeenCalled();
    localeLowerCaseSpy.mockRestore();
  });

  it('maps case-folded characters that expand back to the source range', async () => {
    const page = document.createElement('main');
    page.textContent = 'İ';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'i\u0307' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('İ');
  });

  it('matches an expanded case fold when the query uses the original character', async () => {
    const page = document.createElement('main');
    page.textContent = 'i\u0307';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'İ' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('i\u0307');
  });

  it('matches canonically equivalent Unicode forms and maps the source range', async () => {
    const page = document.createElement('main');
    page.textContent = 'e\u0301 x é';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'é' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      'e\u0301',
      'é',
    ]);

    fireEvent.change(input, { target: { value: 'e\u0301' } });
    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      'e\u0301',
      'é',
    ]);
  });

  it('keeps separate Hangul Jamo syllable ranges after normalization', async () => {
    const page = document.createElement('main');
    page.textContent = '가가';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '가' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      '가',
      '가',
    ]);
  });

  it('combines a precomposed Hangul LV syllable with its trailing Jamo', async () => {
    const page = document.createElement('main');
    page.textContent = '각 각';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '각' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges.map((range) => range.toString())).toEqual([
      '각',
      '각',
    ]);
  });

  it('does not merge non-composing Hangul Jamo extensions into a source range', async () => {
    const page = document.createElement('main');
    page.textContent = '가\uD7CB';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '가' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('가');
  });

  it('does not expand one visible character into duplicate navigation matches', async () => {
    const page = document.createElement('main');
    page.textContent = 'ß';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 's' } });

    expect(screen.getByText('0/0')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();

    fireEvent.change(input, { target: { value: 'ß' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('ß');
  });

  it('matches whitespace collapsed by normal text layout', async () => {
    const page = document.createElement('main');
    page.style.whiteSpace = 'normal';
    page.textContent = 'foo\nbar';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo bar' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('foo\nbar');
  });

  it('removes normal-layout segment breaks between CJK characters', async () => {
    const page = document.createElement('main');
    page.style.whiteSpace = 'normal';
    page.textContent = '你\n好';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '你好' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('你\n好');
  });

  it('keeps normal-layout segment breaks between Korean syllables', async () => {
    const page = document.createElement('main');
    page.style.whiteSpace = 'normal';
    page.textContent = '한\n글';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '한 글' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('한\n글');
  });

  it('removes normal-layout segment breaks around supplementary-plane CJK characters', async () => {
    const page = document.createElement('main');
    page.style.whiteSpace = 'normal';
    page.textContent = '𠮷\n野';

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: '𠮷野' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges[0].toString()).toBe('𠮷\n野');
  });

  it('walks matches with Enter, Shift+Enter, and the navigation buttons', async () => {
    const page = document.createElement('main');
    page.textContent = 'foo foo foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    expect(screen.getByText('1/3')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2/3')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('1/3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.previous' }));
    expect(screen.getByText('3/3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.next' }));
    expect(screen.getByText('1/3')).toBeTruthy();
  });

  it('keeps the active page match when new matches appear before it', async () => {
    const page = document.createElement('main');
    const current = document.createElement('p');
    current.textContent = 'current foo';
    page.append('first foo', current);
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeTruthy();
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.ranges[0].startContainer).toBe(current.firstChild);

    page.prepend('earlier foo');

    await waitFor(() => expect(screen.getByText('3/3')).toBeTruthy());
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.ranges[0].startContainer).toBe(current.firstChild);
  });

  it('navigates from the same page match when content changes before the rescan', async () => {
    const page = document.createElement('main');
    const earlier = document.createElement('p');
    earlier.textContent = 'earlier foo';
    const current = document.createElement('p');
    current.textContent = 'current foo';
    page.append('first foo', current);
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeTruthy();

    page.prepend(earlier);
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByText('1/3')).toBeTruthy();
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.ranges[0].startContainer).toBe(earlier.firstChild);
  });

  it('starts a newly edited query at the first page match', async () => {
    const page = document.createElement('main');
    page.textContent = 'foo Foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Foo' } });

    expect(screen.getByText('1/2')).toBeTruthy();
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)?.ranges[0].startOffset).toBe(0);
  });

  it('refreshes stale ranges before navigating after page text changes', async () => {
    const page = document.createElement('main');
    page.textContent = 'foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    page.textContent = 'bar';
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('0/0')).toBeTruthy();
  });

  it('refreshes matches when page text changes while the bar is open', async () => {
    const page = document.createElement('main');
    page.textContent = 'foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    page.textContent = 'foo foo';
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);
  });

  it('refreshes matches when page visibility attributes change', async () => {
    const page = document.createElement('main');
    const responsive = document.createElement('span');
    responsive.textContent = 'foo';
    page.append(responsive);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    responsive.hidden = true;
    await waitFor(() => expect(screen.getByText('0/0')).toBeTruthy());

    responsive.hidden = false;
    await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());
  });

  it('refreshes matches when a visibility transition ends', async () => {
    const page = document.createElement('main');
    const responsive = document.createElement('span');
    responsive.textContent = 'foo';
    page.append(responsive);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    await act(async () => {
      responsive.style.opacity = '0';
      const transitionEnd = new Event('transitionend', { bubbles: true });
      Object.defineProperty(transitionEnd, 'propertyName', { value: 'opacity' });
      responsive.dispatchEvent(transitionEnd);
    });
    await waitFor(() => expect(screen.getByText('0/0')).toBeTruthy());
  });

  it('refreshes matches after hover and focus visibility changes', async () => {
    const page = document.createElement('main');
    const responsive = document.createElement('button');
    responsive.textContent = 'foo';
    page.append(responsive);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    const walkerSpy = vi.spyOn(document, 'createTreeWalker');
    const initialSearchCount = walkerSpy.mock.calls.length;

    fireEvent.mouseOver(responsive);
    await waitFor(() =>
      expect(walkerSpy.mock.calls.length).toBeGreaterThan(initialSearchCount),
    );
    const hoverSearchCount = walkerSpy.mock.calls.length;

    fireEvent.focusIn(responsive);
    await waitFor(() => expect(walkerSpy.mock.calls.length).toBeGreaterThan(hoverSearchCount));
    walkerSpy.mockRestore();
  });

  it('refreshes matches when details sections expand or collapse', async () => {
    const page = document.createElement('main');
    const details = document.createElement('details');
    details.innerHTML = '<summary>More</summary><span>foo</span>';
    page.append(details);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('0/0')).toBeTruthy();

    details.open = true;
    await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());

    details.open = false;
    await waitFor(() => expect(screen.getByText('0/0')).toBeTruthy());
  });

  it('opts out of window drag regions so page drag strips cannot swallow its buttons', async () => {
    await openFindBar();
    const dialog = screen.getByRole('dialog');
    expect(
      (dialog.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion,
    ).toBe('no-drag');
  });

  it('clears highlights when the query is cleared or the bar closes', async () => {
    const page = document.createElement('main');
    page.textContent = 'foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByText('1/1')).toBeNull();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();
    expect(getHighlight(ACTIVE_HIGHLIGHT_NAME)).toBeUndefined();

    fireEvent.change(input, { target: { value: 'foo' } });
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)).toBeUndefined();
  });

  it('waits for compositionend before searching committed IME text', async () => {
    const page = document.createElement('main');
    page.textContent = '中文';
    const input = await openFindBar(page);
    const walkerSpy = vi.spyOn(document, 'createTreeWalker');

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '中' } });
    expect(screen.queryByText('1/1')).toBeNull();

    fireEvent.compositionEnd(input, { target: { value: '中文' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    const searchCount = walkerSpy.mock.calls.length;
    fireEvent.change(input, { target: { value: '中文' } });
    expect(walkerSpy).toHaveBeenCalledTimes(searchCount);
    walkerSpy.mockRestore();
  });

  it('refreshes matches when a single-select option changes', async () => {
    const page = document.createElement('main');
    const select = document.createElement('select');
    const first = document.createElement('option');
    first.value = 'first';
    first.textContent = 'first';
    const second = document.createElement('option');
    second.value = 'second';
    second.textContent = 'second';
    select.append(first, second);
    page.append(select);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'second' } });
    expect(screen.getByText('0/0')).toBeTruthy();

    select.value = 'second';
    fireEvent.change(select);
    expect(screen.getByText('1/1')).toBeTruthy();
  });

  it('refreshes after a controlled select restores its submitted value', async () => {
    const page = document.createElement('main');
    const select = document.createElement('select');
    const first = document.createElement('option');
    first.value = 'first';
    first.textContent = 'first';
    const second = document.createElement('option');
    second.value = 'second';
    second.textContent = 'second';
    select.append(first, second);
    select.addEventListener('change', () => {
      select.value = 'first';
    });
    page.append(select);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'second' } });
    expect(screen.getByText('0/0')).toBeTruthy();

    select.value = 'second';
    fireEvent.change(select);
    expect(screen.getByText('0/0')).toBeTruthy();
  });

  it('refreshes matches when responsive visibility changes on resize', async () => {
    const page = document.createElement('main');
    const responsive = document.createElement('span');
    responsive.textContent = 'foo';
    page.append(responsive);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();
    const walkerSpy = vi.spyOn(document, 'createTreeWalker');
    const initialWalkCount = walkerSpy.mock.calls.length;

    responsive.style.display = 'none';
    fireEvent(window, new Event('resize'));
    fireEvent(window, new Event('resize'));
    expect(walkerSpy).toHaveBeenCalledTimes(initialWalkCount);
    await waitFor(() => expect(screen.getByText('0/0')).toBeTruthy());

    responsive.style.display = '';
    fireEvent(window, new Event('resize'));
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());
    walkerSpy.mockRestore();
  });

  it('allows arrow navigation to rescan after a zero-result search', async () => {
    const page = document.createElement('main');
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    expect(screen.getByText('0/0')).toBeTruthy();
    const nextButton = screen.getByRole('button', { name: 'findInPage.next' });
    expect((nextButton as HTMLButtonElement).disabled).toBe(false);

    page.textContent = 'foo';
    fireEvent.click(nextButton);
    expect(screen.getByText('1/1')).toBeTruthy();
  });

  it('starts at the first or last match when navigation rescans from zero results', async () => {
    const page = document.createElement('main');
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    page.textContent = 'foo foo';
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.next' }));
    expect(screen.getByText('1/2')).toBeTruthy();

    page.textContent = '';
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.next' }));
    expect(screen.getByText('0/0')).toBeTruthy();

    page.textContent = 'foo foo';
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.previous' }));
    expect(screen.getByText('2/2')).toBeTruthy();
  });

  it('excludes content hidden by zero opacity', async () => {
    const page = document.createElement('main');
    const visible = document.createElement('span');
    visible.textContent = 'foo';
    const transparent = document.createElement('span');
    transparent.textContent = 'foo';
    transparent.style.opacity = '0';
    page.append(visible, transparent);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    transparent.style.opacity = '';
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());
  });

  it('excludes clipping-based screen-reader-only text', async () => {
    const page = document.createElement('main');
    const visible = document.createElement('span');
    visible.textContent = 'foo';
    const srOnly = document.createElement('span');
    srOnly.textContent = 'foo';
    Object.assign(srOnly.style, {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clip: 'rect(0px, 0px, 0px, 0px)',
      whiteSpace: 'nowrap',
    });
    page.append(visible, srOnly);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    expect(screen.getByText('1/1')).toBeTruthy();
    expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
  });

  it('keeps text searchable when a line clamp clips its layout', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const page = document.createElement('main');
    const visible = document.createElement('span');
    visible.textContent = 'foo';
    const clamped = document.createElement('span');
    clamped.textContent = 'foo';
    clamped.style.display = '-webkit-box';
    clamped.style.overflow = 'hidden';
    clamped.style.setProperty('-webkit-line-clamp', '1');
    page.append(visible, clamped);

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value(this: Range) {
        return [{ top: 20, bottom: 30, left: 0, right: 100 }];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this === clamped) return { top: 0, bottom: 10, left: 0, right: 100 };
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar(page);
      fireEvent.change(input, { target: { value: 'foo' } });

      expect(screen.getByText('1/2')).toBeTruthy();
      expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('keeps text searchable through an overflow-hidden ancestor', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const page = document.createElement('main');
    const visible = document.createElement('span');
    visible.textContent = 'foo';
    const clippedContainer = document.createElement('div');
    clippedContainer.style.overflow = 'hidden';
    const clipped = document.createElement('span');
    clipped.textContent = 'foo';
    clippedContainer.append(clipped);
    page.append(visible, clippedContainer);
    let clipBottom = 10;

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value(this: Range) {
        const parent = this.startContainer.parentElement;
        const top = parent === clipped ? 20 : 0;
        return [{ top, bottom: top + 10, left: 0, right: 100 }];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this === clippedContainer) return { top: 0, bottom: clipBottom, left: 0, right: 100 };
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar(page);
      fireEvent.change(input, { target: { value: 'foo' } });

      expect(screen.getByText('1/2')).toBeTruthy();
      expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);

      clipBottom = 100;
      const transitionEnd = new Event('transitionend', { bubbles: true });
      Object.defineProperty(transitionEnd, 'propertyName', { value: 'height' });
      clippedContainer.dispatchEvent(transitionEnd);
      await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('keeps ranges outside the root viewport eligible for navigation', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const root = document.createElement('div');
    root.id = 'root';
    root.style.overflow = 'hidden';
    const page = document.createElement('main');
    page.textContent = 'foo';
    root.append(page);
    document.body.append(root);

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value() {
        return [{ top: 20, bottom: 30, left: 0, right: 100 }];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this === root) return { top: 0, bottom: 10, left: 0, right: 100 };
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar();
      fireEvent.change(input, { target: { value: 'foo' } });

      expect(screen.getByText('1/1')).toBeTruthy();
      expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('keeps scrollable content searchable through a flexible overflow-hidden layout shell', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const layoutShell = document.createElement('div');
    layoutShell.style.display = 'flex';
    layoutShell.style.flexGrow = '1';
    layoutShell.style.overflow = 'hidden';
    const scrollContainer = document.createElement('div');
    scrollContainer.style.overflowY = 'auto';
    const page = document.createElement('main');
    page.textContent = 'foo';
    scrollContainer.append(page);
    layoutShell.append(scrollContainer);
    document.body.append(layoutShell);

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value() {
        return [{ top: 20, bottom: 30, left: 0, right: 100 }];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this === layoutShell) return { top: 0, bottom: 10, left: 0, right: 100 };
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar();
      fireEvent.change(input, { target: { value: 'foo' } });

      expect(screen.getByText('1/1')).toBeTruthy();
      expect(getHighlight(MATCH_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('keeps transformed drawer text searchable while it is outside the viewport', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const drawer = document.createElement('aside');
    drawer.style.position = 'fixed';
    drawer.style.transform = 'translateX(100%)';
    drawer.textContent = 'foo';
    document.body.append(drawer);
    let rangeRect = { top: 0, bottom: 10, left: -100, right: -90 };

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value() {
        return [rangeRect];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value() {
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar();
      fireEvent.change(input, { target: { value: 'foo' } });
      expect(screen.getByText('1/1')).toBeTruthy();

      drawer.style.transform = 'none';
      rangeRect = { top: 0, bottom: 10, left: 0, right: 10 };
      const transitionEnd = new Event('transitionend', { bubbles: true });
      Object.defineProperty(transitionEnd, 'propertyName', { value: 'transform' });
      drawer.dispatchEvent(transitionEnd);
      await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('keeps scrollable content searchable regardless of overflow clipping', async () => {
    const rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const elementRectDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    );
    const page = document.createElement('main');
    const scrollContainer = document.createElement('div');
    scrollContainer.style.overflowX = 'hidden';
    scrollContainer.style.overflowY = 'auto';
    const match = document.createElement('span');
    match.textContent = 'foo';
    scrollContainer.append(match);
    page.append(scrollContainer);
    let rangeRect = { top: 20, bottom: 30, left: 0, right: 100 };

    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value() {
        return [rangeRect];
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this === scrollContainer) return { top: 0, bottom: 10, left: 0, right: 100 };
        return { top: 0, bottom: 100, left: 0, right: 100 };
      },
    });

    try {
      const input = await openFindBar(page);
      fireEvent.change(input, { target: { value: 'foo' } });

      expect(screen.getByText('1/1')).toBeTruthy();

      rangeRect = { top: 0, bottom: 10, left: -20, right: -10 };
      const transitionEnd = new Event('transitionend', { bubbles: true });
      Object.defineProperty(transitionEnd, 'propertyName', { value: 'width' });
      scrollContainer.dispatchEvent(transitionEnd);
      await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());
    } finally {
      if (rangeRectDescriptor) {
        Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
      } else {
        delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
      }
      if (elementRectDescriptor) {
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', elementRectDescriptor);
      } else {
        delete (Element.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      }
    }
  });

  it('cancels a delayed scroll when the bar closes', async () => {
    let nextFrame = 1;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    const cancelAnimationFrameMock = vi.fn((frame: number) => {
      pendingFrames.delete(frame);
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const frame = nextFrame;
      nextFrame += 1;
      pendingFrames.set(frame, callback);
      return frame;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

    const page = document.createElement('main');
    page.textContent = 'foo';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });

    expect(pendingFrames.size).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'findInPage.close' }));

    expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(1);
    expect(pendingFrames.size).toBe(0);
  });

  it('does not refresh responsive visibility while composing with IME', async () => {
    const page = document.createElement('main');
    const responsive = document.createElement('span');
    responsive.textContent = 'foo';
    page.append(responsive);

    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'foo' } });
    expect(screen.getByText('1/1')).toBeTruthy();

    const walkerSpy = vi.spyOn(document, 'createTreeWalker');
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'bar' } });
    const searchCount = walkerSpy.mock.calls.length;

    responsive.style.display = 'none';
    fireEvent(window, new Event('resize'));
    expect(walkerSpy).toHaveBeenCalledTimes(searchCount);

    fireEvent.compositionEnd(input, { target: { value: 'bar' } });
    expect(screen.getByText('0/0')).toBeTruthy();
    walkerSpy.mockRestore();
  });

  it('reopens the bar and selects the whole query', async () => {
    const input = await openFindBar();
    fireEvent.change(input, { target: { value: 'foobar' } });
    input.setSelectionRange(2, 2);

    await act(async () => {
      expect(mocks.shortcutHandler?.(new KeyboardEvent('keydown'))).toBe(true);
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
  });

  it('keeps ordinary-page query on composing Escape, then closes after composition ends', async () => {
    const page = document.createElement('main'); page.textContent = 'apple';
    const input = await openFindBar(page);
    fireEvent.change(input, { target: { value: 'apple' } }); fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true }); fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect.soft(screen.queryByRole('searchbox')).toBe(input); expect.soft(input.value).toBe('apple');
    fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});
