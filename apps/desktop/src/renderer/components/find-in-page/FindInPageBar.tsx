import { scrollRangeIntoView } from '@/lib/scrollRangeIntoView';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { isLightboxCovered } from '@/lib/lightboxLayer';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { BOT_GROUP_MENTION_FORMATTING_TAGS } from '@/components/chat/rehypeBotGroupMentions';
import { getTextPreviewSearchHost, isFindInPageClaimed, isPreviewPopupKeyEvent } from './findInPageOwnership';
import { acquirePageTextAccess, requestPageTextNavigation } from '@/lib/pageTextAccess';

const MATCH_HIGHLIGHT_NAME = 'cindy-find-in-page-match';
const ACTIVE_HIGHLIGHT_NAME = 'cindy-find-in-page-active';
const SEARCH_MATCH_BACKGROUND = 'hsl(var(--search-match-bg))';
const SEARCH_MATCH_FOREGROUND = 'hsl(var(--search-match-fg))';
const SEARCH_ACTIVE_BACKGROUND = 'hsl(var(--search-match-active-bg))';
const SEARCH_ACTIVE_FOREGROUND = 'hsl(var(--search-match-active-fg))';
const SEARCH_REFRESH_DEBOUNCE_MS = 120;

interface TextMatch {
  range: Range;
}

function getHighlightRegistry(): HighlightRegistry | null {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') {
    return null;
  }
  return CSS.highlights;
}

function clearFindHighlights() {
  const registry = getHighlightRegistry();
  if (!registry) return;
  registry.delete(MATCH_HIGHLIGHT_NAME);
  registry.delete(ACTIVE_HIGHLIGHT_NAME);
}

function applyFindHighlights(matches: readonly TextMatch[], activeIndex: number) {
  const registry = getHighlightRegistry();
  if (!registry) return;

  registry.delete(MATCH_HIGHLIGHT_NAME);
  registry.delete(ACTIVE_HIGHLIGHT_NAME);
  if (matches.length === 0) return;

  const matchHighlight = new Highlight();
  for (const match of matches) matchHighlight.add(match.range);
  registry.set(MATCH_HIGHLIGHT_NAME, matchHighlight);
  const activeMatch = matches[activeIndex];
  if (activeMatch) {
    const activeHighlight = new Highlight();
    activeHighlight.priority = 1;
    activeHighlight.add(activeMatch.range);
    registry.set(ACTIVE_HIGHLIGHT_NAME, activeHighlight);
  }
}

function findMatchOffsets(
  value: string,
  query: string,
  whiteSpace = 'normal',
): Array<[number, number]> {
  if (!value || !query) return [];

  const collapseWhitespace = ['normal', 'nowrap', 'pre-line'].includes(whiteSpace);
  const sourceStarts: number[] = [];
  const sourceEnds: number[] = [];
  let searchableValue = '';
  for (let index = 0; index < value.length; index += 1) {
    if (collapseWhitespace && /\s/.test(value[index])) {
      const runStart = index;
      while (index + 1 < value.length && /\s/.test(value[index + 1])) index += 1;
      const runEnd = index + 1;
      const hasSegmentBreak = /[\r\n\f]/.test(value.slice(runStart, runEnd));
      const previousCharacter = getCodePointBefore(value, runStart);
      const nextCharacter = getCodePointAt(value, runEnd);
      if (hasSegmentBreak && isCjkCharacter(previousCharacter) && isCjkCharacter(nextCharacter)) {
        continue;
      }
      if (searchableValue.at(-1) !== ' ') {
        searchableValue += ' ';
        sourceStarts.push(runStart);
        sourceEnds.push(runEnd);
      } else {
        sourceEnds[sourceEnds.length - 1] = runEnd;
      }
      continue;
    }
    searchableValue += value[index];
    sourceStarts.push(index);
    sourceEnds.push(index + 1);
  }

  const searchableQuery = collapseWhitespace ? query.replace(/\s+/g, ' ') : query;
  const normalizedQuery = unicodeCaseFold(searchableQuery.normalize('NFC'));
  const offsets: Array<[number, number]> = [];

  const foldedValue = foldSearchValue(
    normalizeSearchValue(searchableValue, sourceStarts, sourceEnds),
  );
  let start = 0;
  while (start <= foldedValue.value.length - normalizedQuery.length) {
    const matchStart = foldedValue.value.indexOf(normalizedQuery, start);
    if (matchStart < 0) break;
    const matchEnd = matchStart + normalizedQuery.length - 1;
    offsets.push([foldedValue.starts[matchStart], foldedValue.ends[matchEnd]]);
    start = matchStart + normalizedQuery.length;
  }
  return offsets;
}

function unicodeCaseFold(value: string): string {
  return value.toLowerCase().replace(/\u03c2/g, '\u03c3');
}

function normalizeSearchValue(
  value: string,
  sourceStarts: readonly number[],
  sourceEnds: readonly number[],
): { value: string; starts: number[]; ends: number[] } {
  const characters: Array<{ value: string; start: number; end: number }> = [];
  for (let index = 0; index < value.length; ) {
    const character = getCodePointAt(value, index);
    const end = index + character.length;
    characters.push({
      value: character,
      start: sourceStarts[index],
      end: sourceEnds[end - 1],
    });
    index = end;
  }

  let normalizedValue = '';
  const normalizedStarts: number[] = [];
  const normalizedEnds: number[] = [];
  for (let index = 0; index < characters.length; ) {
    let end = index + 1;
    if (
      isHangulLeadingJamo(characters[index].value) &&
      isHangulVowelJamo(characters[end]?.value)
    ) {
      end += 1;
      if (isHangulTrailingJamo(characters[end]?.value)) end += 1;
    } else if (
      isHangulLvSyllable(characters[index].value) &&
      isHangulTrailingJamo(characters[end]?.value)
    ) {
      end += 1;
    }
    while (end < characters.length && isCombiningMark(characters[end].value)) end += 1;

    const normalizedChunk = characters
      .slice(index, end)
      .map((character) => character.value)
      .join('')
      .normalize('NFC');
    const sourceStart = characters[index].start;
    const sourceEnd = characters[end - 1].end;
    normalizedValue += normalizedChunk;
    for (let offset = 0; offset < normalizedChunk.length; offset += 1) {
      normalizedStarts.push(sourceStart);
      normalizedEnds.push(sourceEnd);
    }
    index = end;
  }

  return { value: normalizedValue, starts: normalizedStarts, ends: normalizedEnds };
}

function isCombiningMark(value: string): boolean {
  return /^\p{M}$/u.test(value);
}

function getCodePoint(value: string | undefined): number | undefined {
  return value?.codePointAt(0);
}

function isHangulLeadingJamo(value: string | undefined): boolean {
  const codePoint = getCodePoint(value);
  if (codePoint === undefined) return false;
  return codePoint >= 0x1100 && codePoint <= 0x1112;
}

function isHangulVowelJamo(value: string | undefined): boolean {
  const codePoint = getCodePoint(value);
  if (codePoint === undefined) return false;
  return codePoint >= 0x1161 && codePoint <= 0x1175;
}

function isHangulTrailingJamo(value: string | undefined): boolean {
  const codePoint = getCodePoint(value);
  if (codePoint === undefined) return false;
  return codePoint >= 0x11a8 && codePoint <= 0x11c2;
}

function isHangulLvSyllable(value: string | undefined): boolean {
  const codePoint = getCodePoint(value);
  return (
    codePoint !== undefined &&
    codePoint >= 0xac00 &&
    codePoint <= 0xd7a3 &&
    (codePoint - 0xac00) % 28 === 0
  );
}

function foldSearchValue(
  normalizedValue: { value: string; starts: number[]; ends: number[] },
): { value: string; starts: number[]; ends: number[] } {
  let foldedValue = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < normalizedValue.value.length; ) {
    const character = getCodePointAt(normalizedValue.value, index);
    const end = index + character.length;
    const foldedCharacter = unicodeCaseFold(character);
    const sourceStart = normalizedValue.starts[index];
    const sourceEnd = normalizedValue.ends[end - 1];
    foldedValue += foldedCharacter;
    for (let offset = 0; offset < foldedCharacter.length; offset += 1) {
      starts.push(sourceStart);
      ends.push(sourceEnd);
    }
    index = end;
  }
  return { value: foldedValue, starts, ends };
}

function getCodePointBefore(value: string, index: number): string {
  if (index <= 0) return '';
  let start = index - 1;
  const codeUnit = value.charCodeAt(start);
  if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff && start > 0) {
    const previousCodeUnit = value.charCodeAt(start - 1);
    if (previousCodeUnit >= 0xd800 && previousCodeUnit <= 0xdbff) start -= 1;
  }
  return value.slice(start, index);
}

function getCodePointAt(value: string, index: number): string {
  if (index < 0 || index >= value.length) return '';
  const codeUnit = value.charCodeAt(index);
  if (
    codeUnit >= 0xd800 &&
    codeUnit <= 0xdbff &&
    index + 1 < value.length &&
    value.charCodeAt(index + 1) >= 0xdc00 &&
    value.charCodeAt(index + 1) <= 0xdfff
  ) {
    return value.slice(index, index + 2);
  }
  return value[index];
}

function isVisuallyClipped(style: CSSStyleDeclaration): boolean {
  const clip = style.clip.trim().toLowerCase();
  const clipPath = style.clipPath.trim().toLowerCase();
  const hasZeroRectClip = /^rect\(\s*0(?:px)?[ ,]+0(?:px)?[ ,]+0(?:px)?[ ,]+0(?:px)?\s*\)$/.test(
    clip,
  );
  if (hasZeroRectClip) return true;
  if (clipPath === 'none' || clipPath === '') return false;

  const width = Number.parseFloat(style.width);
  const height = Number.parseFloat(style.height);
  const isTiny = Number.isFinite(width) && Number.isFinite(height) && width <= 1 && height <= 1;
  return isTiny && (style.position === 'absolute' || style.position === 'fixed');
}

function isCjkCharacter(value: string): boolean {
  if (!value) return false;
  const codePoint = value.codePointAt(0);
  if (codePoint === undefined) return false;
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x20000 && codePoint <= 0x2ffff)
  );
}

function getCachedComputedStyle(
  element: HTMLElement,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): CSSStyleDeclaration {
  const cachedStyle = styleCache.get(element);
  if (cachedStyle) return cachedStyle;
  const style = window.getComputedStyle(element);
  styleCache.set(element, style);
  return style;
}

function isElementExcluded(
  element: HTMLElement,
  excludedRoot: HTMLElement | null,
  visibilityCache: WeakMap<HTMLElement, boolean>,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): boolean {
  if (element === excludedRoot || element.hidden) return true;
  const tagName = element.tagName.toLowerCase();
  if (
    tagName === 'script' ||
    tagName === 'style' ||
    tagName === 'noscript' ||
    tagName === 'template'
  ) {
    return true;
  }
  if (tagName === 'option') {
    const select = element.closest('select');
    const option = element as HTMLOptionElement;
    if (select && !select.multiple && select.size <= 1 && !option.selected) return true;
  }
  const cachedHidden = visibilityCache.get(element);
  if (cachedHidden !== undefined) return cachedHidden;
  const style = getCachedComputedStyle(element, styleCache);
  const hiddenByStyle =
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.opacity === '0' ||
    isVisuallyClipped(style);
  visibilityCache.set(element, hiddenByStyle);
  return hiddenByStyle;
}

function isExcludedTextNode(
  node: Text,
  excludedRoot: HTMLElement | null,
  visibilityCache: WeakMap<HTMLElement, boolean>,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): boolean {
  let element = node.parentElement;
  while (element) {
    if (isElementExcluded(element, excludedRoot, visibilityCache, styleCache)) return true;
    if (element.tagName.toLowerCase() === 'details' && !element.hasAttribute('open')) {
      const summary = Array.from(element.children).find(
        (child) => child.tagName.toLowerCase() === 'summary',
      );
      if (!summary || !summary.contains(node)) return true;
    }
    element = element.parentElement;
  }
  return false;
}

const GROUP_MENTION_SELECTOR = '[data-bot-group-mention]';
const GROUP_MENTION_BARRIER_SELECTOR = '[data-math-block], .katex, .katex-display';

function isMentionSpan(element: HTMLElement): boolean {
  return element.matches(GROUP_MENTION_SELECTOR);
}

function isInlineFormattingWrapper(
  element: HTMLElement,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): boolean {
  if (
    !BOT_GROUP_MENTION_FORMATTING_TAGS.has(element.tagName.toLowerCase()) ||
    element.matches(GROUP_MENTION_BARRIER_SELECTOR)
  ) {
    return false;
  }
  const display = getCachedComputedStyle(element, styleCache).display;
  return display === '' || display === 'inline';
}

function isMentionRunElement(
  element: HTMLElement,
  excludedRoot: HTMLElement | null,
  visibilityCache: WeakMap<HTMLElement, boolean>,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): boolean {
  if (isElementExcluded(element, excludedRoot, visibilityCache, styleCache)) return false;
  return isMentionSpan(element) || isInlineFormattingWrapper(element, styleCache);
}

function findMentionRunContainer(
  node: Text,
  searchRoot: Node,
  excludedRoot: HTMLElement | null,
  visibilityCache: WeakMap<HTMLElement, boolean>,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
): HTMLElement | null {
  let container = node.parentElement;
  while (
    container &&
    container !== searchRoot &&
    container.parentElement &&
    isMentionRunElement(container, excludedRoot, visibilityCache, styleCache)
  ) {
    container = container.parentElement;
  }
  return container;
}

function indexContainerMentionRuns(
  container: HTMLElement,
  excludedRoot: HTMLElement | null,
  visibilityCache: WeakMap<HTMLElement, boolean>,
  styleCache: WeakMap<HTMLElement, CSSStyleDeclaration>,
  runsByNode: WeakMap<Text, Text[]>,
): void {
  const containerIsMention = isMentionSpan(container);
  if (!containerIsMention && !container.querySelector(GROUP_MENTION_SELECTOR)) return;
  let current: Text[] = [];
  let hasMention = containerIsMention;
  const flush = () => {
    if (hasMention && current.length > 0) {
      for (const text of current) runsByNode.set(text, current);
    }
    current = [];
    hasMention = containerIsMention;
  };
  const visit = (parent: Node) => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child instanceof Text) {
        current.push(child);
      } else if (
        child instanceof HTMLElement &&
        isMentionRunElement(child, excludedRoot, visibilityCache, styleCache)
      ) {
        const before = current.length;
        visit(child);
        if (isMentionSpan(child) && current.length > before) hasMention = true;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        flush();
      }
    }
  };
  visit(container);
  flush();
}

function appendTextRunMatches(matches: TextMatch[], run: readonly Text[], query: string, whiteSpace: string): void {
  let offset = 0;
  const parts = run.map(node => {
    const start = offset;
    offset += node.length;
    return { node, start, end: offset };
  });
  for (const [start, end] of findMatchOffsets(run.map(node => node.data).join(''), query, whiteSpace)) {
    const first = parts.find(part => part.end > start);
    const last = parts.find(part => part.end >= end);
    if (!first || !last) continue;
    const range = document.createRange();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, end - last.start);
    matches.push({ range });
  }
}

function collectTextMatches(query: string, excludedRoot: HTMLElement | null): TextMatch[] {
  if (!query) return [];

  const matches: TextMatch[] = [];
  const visibilityCache = new WeakMap<HTMLElement, boolean>();
  const styleCache = new WeakMap<HTMLElement, CSSStyleDeclaration>();
  const matchedRunNodes = new WeakSet<Text>();
  const scannedContainers = new WeakSet<HTMLElement>();
  const mentionRunsByNode = new WeakMap<Text, Text[]>();
  const preview = getTextPreviewSearchHost();
  const searchRoot = preview
    ? preview.querySelector('[data-text-lightbox-search-root]')
    : document.body;
  if (!searchRoot) return [];
  const walker = document.createTreeWalker(searchRoot, 4);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    if (!matchedRunNodes.has(textNode) && !isExcludedTextNode(textNode, excludedRoot, visibilityCache, styleCache)) {
      const container = findMentionRunContainer(textNode, searchRoot, excludedRoot, visibilityCache, styleCache);
      if (container && !scannedContainers.has(container)) {
        scannedContainers.add(container);
        indexContainerMentionRuns(container, excludedRoot, visibilityCache, styleCache, mentionRunsByNode);
      }
      const run = mentionRunsByNode.get(textNode);
      const parentElement = run ? container : textNode.parentElement;
      const parentStyle = parentElement ? getCachedComputedStyle(parentElement, styleCache) : null;
      const whiteSpace = parentStyle?.whiteSpace || 'normal';
      if (run) {
        run.forEach(part => matchedRunNodes.add(part));
        appendTextRunMatches(matches, run, query, whiteSpace);
      } else {
        for (const [start, end] of findMatchOffsets(textNode.data, query, whiteSpace)) {
          const range = document.createRange();
          range.setStart(textNode, start);
          range.setEnd(textNode, end);
          matches.push({ range });
        }
      }
    }
    node = walker.nextNode();
  }
  return matches;
}

function isInsideRoot(node: Node, root: HTMLElement | null): boolean {
  return Boolean(root && (node === root || root.contains(node)));
}


export function FindInPageBar() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [previewHost, setPreviewHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(
    () => open && !previewHost ? acquirePageTextAccess() : undefined,
    [open, previewHost],
  );
  const [text, setText] = useState('');
  const [matches, setMatches] = useState(0);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previewOpenerRef = useRef<HTMLElement | null>(null);
  const rangesRef = useRef<TextMatch[]>([]);
  const activeRef = useRef(0);
  const pendingScrollFrameRef = useRef<number | null>(null);
  const pendingRefreshTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const compositionCommitRef = useRef<string | null>(null);

  const clearSearchResults = useCallback(() => {
    rangesRef.current = [];
    activeRef.current = 0;
    setMatches(0);
    setActive(0);
    clearFindHighlights();
  }, []);

  const cancelPendingScroll = useCallback(() => {
    const frame = pendingScrollFrameRef.current;
    pendingScrollFrameRef.current = null;
    if (frame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frame);
    }
  }, []);

  const scrollToMatch = useCallback(
    (range: Range | undefined) => {
      cancelPendingScroll();
      if (!range) return;
      const element = range.startContainer.parentElement;
      if (!element || isInsideRoot(element, rootRef.current)) return;
      if (requestPageTextNavigation(range)) return;
      scrollRangeIntoView(range);
      if (typeof requestAnimationFrame === 'function') {
        pendingScrollFrameRef.current = requestAnimationFrame(() => {
          pendingScrollFrameRef.current = null;
          if (
            range.startContainer.isConnected &&
            rangesRef.current[activeRef.current]?.range === range
          ) {
            scrollRangeIntoView(range);
          }
        });
      }
    },
    [cancelPendingScroll],
  );

  const applySearch = useCallback(
    (query: string, requestedActive?: number, shouldScroll = false) => {
      const previousMatch = requestedActive === undefined
        ? undefined
        : rangesRef.current[requestedActive]?.range;
      const nextRanges = collectTextMatches(query, rootRef.current);
      const preservedIndex = previousMatch
        ? nextRanges.findIndex(({ range }) =>
            range.startContainer === previousMatch.startContainer &&
            range.startOffset === previousMatch.startOffset &&
            range.endContainer === previousMatch.endContainer &&
            range.endOffset === previousMatch.endOffset)
        : -1;
      const nextActive = preservedIndex >= 0
        ? preservedIndex
        : nextRanges.length ? (requestedActive ?? 0) % nextRanges.length : 0;
      rangesRef.current = nextRanges;
      activeRef.current = nextActive;
      setMatches(nextRanges.length);
      setActive(nextActive);
      applyFindHighlights(nextRanges, nextActive);
      if (shouldScroll) scrollToMatch(nextRanges[nextActive]?.range);
    },
    [scrollToMatch],
  );

  const moveActive = useCallback(
    (direction: 1 | -1) => {
      const hadMatches = rangesRef.current.length > 0;
      if (text) applySearch(text, activeRef.current);
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const nextActive = hadMatches
        ? (activeRef.current + direction + ranges.length) % ranges.length
        : direction === 1
          ? 0
          : ranges.length - 1;
      activeRef.current = nextActive;
      setActive(nextActive);
      applyFindHighlights(ranges, nextActive);
      scrollToMatch(ranges[nextActive]?.range);
    },
    [applySearch, scrollToMatch, text],
  );

  const close = useCallback(() => {
    cancelPendingScroll();
    setOpen(false);
    setText('');
    setPreviewHost(null);
    isComposingRef.current = false;
    compositionCommitRef.current = null;
    clearSearchResults();
    const opener = previewOpenerRef.current;
    previewOpenerRef.current = null;
    if (opener?.isConnected && !isLightboxCovered(opener)) {
      opener.focus({ preventScroll: true });
    }
  }, [cancelPendingScroll, clearSearchResults]);

  const rememberPreviewOpener = useCallback((host: HTMLElement | null) => {
    const focused = document.activeElement;
    previewOpenerRef.current = host && focused instanceof HTMLElement && host.contains(focused)
      ? focused
      : host?.querySelector<HTMLElement>('button:not(:disabled)') ?? null;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const syncPreview = () => {
      const nextHost = getTextPreviewSearchHost();
      if (nextHost && isLightboxCovered(nextHost)) {
        close();
        return;
      }
      if (nextHost === previewHost) return;
      if (previewHost && !nextHost) {
        close();
        return;
      }
      cancelPendingScroll();
      rememberPreviewOpener(nextHost);
      setPreviewHost(nextHost);
      setText('');
      isComposingRef.current = false;
      compositionCommitRef.current = null;
      clearSearchResults();
    };
    syncPreview();
    const observer = new MutationObserver(syncPreview);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [open, previewHost, close, cancelPendingScroll, clearSearchResults, rememberPreviewOpener]);

  useLayoutEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open, previewHost]);

  useEffect(() => {
    if (!open || !previewHost) return;
    let fullscreen = previewHost.contains(document.fullscreenElement);
    let exitedFullscreenAt = -Infinity;
    let handledFullscreenExit = false;
    const onFullscreenChange = () => {
      const next = previewHost.contains(document.fullscreenElement);
      if (fullscreen && !next) {
        exitedFullscreenAt = handledFullscreenExit ? -Infinity : performance.now();
      }
      fullscreen = next;
      handledFullscreenExit = false;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') exitedFullscreenAt = -Infinity;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isLightboxCovered(previewHost)) return;
      if (isPreviewPopupKeyEvent(event, previewHost)) return;
      if (event.isComposing || event.keyCode === 229) {
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const ownsNativeFullscreen = previewHost.contains(document.fullscreenElement);
      if (fullscreen || ownsNativeFullscreen || performance.now() - exitedFullscreenAt < 250) {
        exitedFullscreenAt = -Infinity;
        handledFullscreenExit = fullscreen || ownsNativeFullscreen;
        if (ownsNativeFullscreen) {
          void document.exitFullscreen().catch(() => { handledFullscreenExit = false; });
        }
        return;
      }
      if (!event.repeat) close();
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [open, previewHost, close]);

  useEffect(() => () => clearFindHighlights(), []);

  useEffect(() => {
    if (!open || !text) return;

    const refreshSearch = () => {
      if (isComposingRef.current) return;
      const revealLoadedMatch = Boolean(getTextPreviewSearchHost()) && rangesRef.current.length === 0;
      applySearch(text, activeRef.current, revealLoadedMatch);
    };
    const scheduleRefresh = () => {
      if (isComposingRef.current) return;
      const pendingTimer = pendingRefreshTimerRef.current;
      if (pendingTimer !== null) window.clearTimeout(pendingTimer);

      pendingRefreshTimerRef.current = window.setTimeout(() => {
        pendingRefreshTimerRef.current = null;
        refreshSearch();
      }, SEARCH_REFRESH_DEBOUNCE_MS);
    };
    const handleResize = () => scheduleRefresh();
    const handleChange = (event: Event) => {
      if (event.target instanceof HTMLSelectElement) refreshSearch();
    };
    const handleTransitionEnd = (event: Event) => {
      const target = event.target;
      const propertyName = (event as TransitionEvent).propertyName;
      if (
        !(target instanceof Node) ||
        isInsideRoot(target, rootRef.current) ||
        ![
          'opacity',
          'visibility',
          'width',
          'height',
          'max-width',
          'max-height',
          'transform',
        ].includes(propertyName)
      ) {
        return;
      }
      scheduleRefresh();
    };
    const handlePotentialVisibilityChange = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || isInsideRoot(target, rootRef.current)) return;
      scheduleRefresh();
    };
    const observer =
      typeof MutationObserver === 'function'
        ? new MutationObserver((records) => {
            const root = rootRef.current;
            if (!root || records.every((record) => isInsideRoot(record.target, root))) return;
            scheduleRefresh();
          })
        : null;

    window.addEventListener('resize', handleResize);
    document.addEventListener('change', handleChange);
    document.addEventListener('transitionend', handleTransitionEnd);
    document.addEventListener('mouseover', handlePotentialVisibilityChange);
    document.addEventListener('mouseout', handlePotentialVisibilityChange);
    document.addEventListener('focusin', handlePotentialVisibilityChange);
    document.addEventListener('focusout', handlePotentialVisibilityChange);
    observer?.observe(previewHost ?? document.body, {
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open'],
      subtree: true,
    });
    return () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('change', handleChange);
      document.removeEventListener('transitionend', handleTransitionEnd);
      document.removeEventListener('mouseover', handlePotentialVisibilityChange);
      document.removeEventListener('mouseout', handlePotentialVisibilityChange);
      document.removeEventListener('focusin', handlePotentialVisibilityChange);
      document.removeEventListener('focusout', handlePotentialVisibilityChange);
      observer?.disconnect();
      const timer = pendingRefreshTimerRef.current;
      pendingRefreshTimerRef.current = null;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [applySearch, open, previewHost, text]);

  useAppShortcut('find-in-page', () => {
    const preview = getTextPreviewSearchHost();
    if (preview && (isLightboxCovered(preview) || preview.contains(document.fullscreenElement))) return false;
    if (!preview && isFindInPageClaimed()) return false;
    const sessionSearch = !preview && Array.from(document.querySelectorAll<HTMLElement>('[data-session-history-search]')).find(
      (host) => !host.closest('[data-split-pane-owner="false"]') && host.getClientRects().length > 0,
    );
    if (sessionSearch && !isLightboxCovered(sessionSearch) && !document.querySelector('[aria-modal="true"]')) {
      if (open) close();
      sessionSearch.dispatchEvent(new Event('open-session-history-search'));
      return true;
    }
    if (!open || previewHost !== preview) rememberPreviewOpener(preview);
    setPreviewHost(preview);
    setOpen(true);
    queueMicrotask(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return true;
  });

  if (!open) return null;

  const bar = (
    <div
      ref={rootRef}
      onKeyDown={(event) => {
        if (
          previewHost || event.key !== 'Escape' || event.defaultPrevented || event.repeat ||
          isComposingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
          document.fullscreenElement || isLightboxCovered(event.currentTarget) ||
          !(event.target instanceof Element) || !event.currentTarget.contains(event.target.closest('button'))
        ) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      className={cn(
        previewHost ? 'absolute right-3 top-16 z-raised' : 'fixed right-4 top-[54px] z-float',
        'flex items-center gap-1',
        'rounded-lg border border-border',
        'bg-popover text-popover-foreground',
        'shadow-[shadow:var(--shadow-menu)]',
        'px-2 py-1.5',
        previewHost ? 'w-80 max-w-[calc(100%-24px)]' : 'min-w-[280px]',
        'origin-top-right animate-float-in',
      )}
      style={WINDOW_NO_DRAG_STYLE}
      role="dialog"
      aria-label={t('findInPage.dialogAriaLabel')}
    >
      <style>{`
        ::highlight(${MATCH_HIGHLIGHT_NAME}) {
          background-color: ${SEARCH_MATCH_BACKGROUND};
          color: ${SEARCH_MATCH_FOREGROUND};
        }
        ::highlight(${ACTIVE_HIGHLIGHT_NAME}) {
          background-color: ${SEARCH_ACTIVE_BACKGROUND};
          color: ${SEARCH_ACTIVE_FOREGROUND};
          text-decoration: underline;
          text-decoration-color: ${SEARCH_ACTIVE_FOREGROUND};
          text-decoration-thickness: 2px;
        }
      `}</style>
      <div className="relative flex-1 min-w-0 overflow-hidden">
        <input
          ref={inputRef}
          type="text"
          role="searchbox"
          aria-label={t('findInPage.placeholder')}
          autoComplete="off"
          value={text}
          placeholder={t('findInPage.placeholder')}
          onChange={(e) => {
            const next = e.target.value;
            const nativeIsComposing =
              'isComposing' in e.nativeEvent && e.nativeEvent.isComposing === true;
            setText(next);
            if (compositionCommitRef.current === next) {
              compositionCommitRef.current = null;
              return;
            }
            compositionCommitRef.current = null;
            if (isComposingRef.current || nativeIsComposing) return;
            applySearch(next, undefined, true);
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
            compositionCommitRef.current = null;
            clearSearchResults();
          }}
          onCompositionEnd={(e) => {
            const committed = e.currentTarget.value;
            isComposingRef.current = false;
            compositionCommitRef.current = committed;
            setText(committed);
            applySearch(committed, undefined, true);
          }}
          onKeyDown={(e) => {
            if (
              e.key === 'Escape' && !e.defaultPrevented &&
              !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              close();
            } else if (
              e.key === 'Enter' &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              moveActive(e.shiftKey ? -1 : 1);
            }
          }}
          className={cn(
            'w-full min-w-0',
            'bg-transparent outline-none',
            'text-sm',
            'placeholder:text-[var(--text-placeholder)]',
          )}
        />
      </div>
      <span
        className="text-xs tabular-nums text-muted-foreground select-none whitespace-nowrap px-1"
        aria-live="polite"
      >
        {text ? (matches > 0 ? `${active + 1}/${matches}` : '0/0') : ''}
      </span>
      <button
        type="button"
        aria-label={t('findInPage.previous')}
        disabled={!text}
        onClick={() => moveActive(-1)}
        className={cn(
          'flex h-6 w-6 items-center justify-center rounded-lg',
          'hover:bg-titlebar-button-hover',
          'disabled:opacity-40 disabled:hover:bg-transparent',
          'focus-visible:outline-none',
        )}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        aria-label={t('findInPage.next')}
        disabled={!text}
        onClick={() => moveActive(1)}
        className={cn(
          'flex h-6 w-6 items-center justify-center rounded-lg',
          'hover:bg-titlebar-button-hover',
          'disabled:opacity-40 disabled:hover:bg-transparent',
          'focus-visible:outline-none',
        )}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        aria-label={t('findInPage.close')}
        onClick={close}
        className={cn(
          'flex h-6 w-6 items-center justify-center rounded-lg',
          'hover:bg-titlebar-button-hover',
          'focus-visible:outline-none',
        )}
      >
        <X size={14} />
      </button>
    </div>
  );

  return previewHost
    ? createPortal(bar, previewHost)
    : bar;
}
