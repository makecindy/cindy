import { useEffect, useRef, type RefObject } from 'react';
import type { RootContent } from 'hast';
import { highlightCodeToHast, VIEWPORT_HIGHLIGHT_ATTR } from './rehypeHighlightShared';

export const CODE_HIGHLIGHT_PRIORITY = -1;
export const VIEWPORT_OVERSCAN_LINES = 30;
export const VIEWPORT_OVERSCAN_PX = 400;
export const MAX_VIEWPORT_SLICE_CHARS = 24 * 1024;
export const MAX_HIGHLIGHT_LINE_CHARS = 8 * 1024;
export const MAX_EXPORT_MATERIALIZE_CHARS = 512 * 1024;
const STYLE_ATTR = 'data-cindy-code-highlights';
const HIGHLIGHT_NAME_PREFIX = 'cindy-code-';

interface TokenSpec {
  id: string;
  highlightName: string;
  probeClass: string;
  parentClass?: string;
  captureBackground?: boolean;
}

const TOKEN_SPECS: readonly TokenSpec[] = [
  { id: 'doctag', highlightName: `${HIGHLIGHT_NAME_PREFIX}doctag`, probeClass: 'hljs-doctag' },
  { id: 'keyword', highlightName: `${HIGHLIGHT_NAME_PREFIX}keyword`, probeClass: 'hljs-keyword' },
  { id: 'meta-keyword', highlightName: `${HIGHLIGHT_NAME_PREFIX}meta-keyword`, probeClass: 'hljs-keyword', parentClass: 'hljs-meta' },
  { id: 'template-tag', highlightName: `${HIGHLIGHT_NAME_PREFIX}template-tag`, probeClass: 'hljs-template-tag' },
  { id: 'template-variable', highlightName: `${HIGHLIGHT_NAME_PREFIX}template-variable`, probeClass: 'hljs-template-variable' },
  { id: 'type', highlightName: `${HIGHLIGHT_NAME_PREFIX}type`, probeClass: 'hljs-type' },
  { id: 'variable-language', highlightName: `${HIGHLIGHT_NAME_PREFIX}variable-language`, probeClass: 'hljs-variable language_' },
  { id: 'variable-constant', highlightName: `${HIGHLIGHT_NAME_PREFIX}variable-constant`, probeClass: 'hljs-variable constant_' },
  { id: 'title', highlightName: `${HIGHLIGHT_NAME_PREFIX}title`, probeClass: 'hljs-title' },
  { id: 'title-class', highlightName: `${HIGHLIGHT_NAME_PREFIX}title-class`, probeClass: 'hljs-title class_' },
  { id: 'title-class-inherited', highlightName: `${HIGHLIGHT_NAME_PREFIX}title-class-inherited`, probeClass: 'hljs-title class_ inherited__' },
  { id: 'title-function', highlightName: `${HIGHLIGHT_NAME_PREFIX}title-function`, probeClass: 'hljs-title function_' },
  { id: 'attr', highlightName: `${HIGHLIGHT_NAME_PREFIX}attr`, probeClass: 'hljs-attr' },
  { id: 'attribute', highlightName: `${HIGHLIGHT_NAME_PREFIX}attribute`, probeClass: 'hljs-attribute' },
  { id: 'literal', highlightName: `${HIGHLIGHT_NAME_PREFIX}literal`, probeClass: 'hljs-literal' },
  { id: 'meta', highlightName: `${HIGHLIGHT_NAME_PREFIX}meta`, probeClass: 'hljs-meta' },
  { id: 'meta-string', highlightName: `${HIGHLIGHT_NAME_PREFIX}meta-string`, probeClass: 'hljs-string', parentClass: 'hljs-meta' },
  { id: 'number', highlightName: `${HIGHLIGHT_NAME_PREFIX}number`, probeClass: 'hljs-number' },
  { id: 'operator', highlightName: `${HIGHLIGHT_NAME_PREFIX}operator`, probeClass: 'hljs-operator' },
  { id: 'variable', highlightName: `${HIGHLIGHT_NAME_PREFIX}variable`, probeClass: 'hljs-variable' },
  { id: 'selector-attr', highlightName: `${HIGHLIGHT_NAME_PREFIX}selector-attr`, probeClass: 'hljs-selector-attr' },
  { id: 'selector-class', highlightName: `${HIGHLIGHT_NAME_PREFIX}selector-class`, probeClass: 'hljs-selector-class' },
  { id: 'selector-id', highlightName: `${HIGHLIGHT_NAME_PREFIX}selector-id`, probeClass: 'hljs-selector-id' },
  { id: 'regexp', highlightName: `${HIGHLIGHT_NAME_PREFIX}regexp`, probeClass: 'hljs-regexp' },
  { id: 'string', highlightName: `${HIGHLIGHT_NAME_PREFIX}string`, probeClass: 'hljs-string' },
  { id: 'built-in', highlightName: `${HIGHLIGHT_NAME_PREFIX}built-in`, probeClass: 'hljs-built_in' },
  { id: 'symbol', highlightName: `${HIGHLIGHT_NAME_PREFIX}symbol`, probeClass: 'hljs-symbol' },
  { id: 'comment', highlightName: `${HIGHLIGHT_NAME_PREFIX}comment`, probeClass: 'hljs-comment' },
  { id: 'code', highlightName: `${HIGHLIGHT_NAME_PREFIX}code`, probeClass: 'hljs-code' },
  { id: 'formula', highlightName: `${HIGHLIGHT_NAME_PREFIX}formula`, probeClass: 'hljs-formula' },
  { id: 'name', highlightName: `${HIGHLIGHT_NAME_PREFIX}name`, probeClass: 'hljs-name' },
  { id: 'quote', highlightName: `${HIGHLIGHT_NAME_PREFIX}quote`, probeClass: 'hljs-quote' },
  { id: 'selector-tag', highlightName: `${HIGHLIGHT_NAME_PREFIX}selector-tag`, probeClass: 'hljs-selector-tag' },
  { id: 'selector-pseudo', highlightName: `${HIGHLIGHT_NAME_PREFIX}selector-pseudo`, probeClass: 'hljs-selector-pseudo' },
  { id: 'subst', highlightName: `${HIGHLIGHT_NAME_PREFIX}subst`, probeClass: 'hljs-subst' },
  { id: 'section', highlightName: `${HIGHLIGHT_NAME_PREFIX}section`, probeClass: 'hljs-section' },
  { id: 'bullet', highlightName: `${HIGHLIGHT_NAME_PREFIX}bullet`, probeClass: 'hljs-bullet' },
  { id: 'addition', highlightName: `${HIGHLIGHT_NAME_PREFIX}addition`, probeClass: 'hljs-addition', captureBackground: true },
  { id: 'deletion', highlightName: `${HIGHLIGHT_NAME_PREFIX}deletion`, probeClass: 'hljs-deletion', captureBackground: true },
  { id: 'punctuation', highlightName: `${HIGHLIGHT_NAME_PREFIX}punctuation`, probeClass: 'hljs-punctuation' },
  { id: 'tag', highlightName: `${HIGHLIGHT_NAME_PREFIX}tag`, probeClass: 'hljs-tag' },
  { id: 'link', highlightName: `${HIGHLIGHT_NAME_PREFIX}link`, probeClass: 'hljs-link' },
  { id: 'emphasis', highlightName: `${HIGHLIGHT_NAME_PREFIX}emphasis`, probeClass: 'hljs-emphasis' },
  { id: 'strong', highlightName: `${HIGHLIGHT_NAME_PREFIX}strong`, probeClass: 'hljs-strong' },
];

const SIMPLE_CLASS_TO_HIGHLIGHT = new Map<string, string>([
  ['hljs-doctag', `${HIGHLIGHT_NAME_PREFIX}doctag`],
  ['hljs-keyword', `${HIGHLIGHT_NAME_PREFIX}keyword`],
  ['hljs-template-tag', `${HIGHLIGHT_NAME_PREFIX}template-tag`],
  ['hljs-template-variable', `${HIGHLIGHT_NAME_PREFIX}template-variable`],
  ['hljs-type', `${HIGHLIGHT_NAME_PREFIX}type`],
  ['hljs-title', `${HIGHLIGHT_NAME_PREFIX}title`],
  ['hljs-attr', `${HIGHLIGHT_NAME_PREFIX}attr`],
  ['hljs-attribute', `${HIGHLIGHT_NAME_PREFIX}attribute`],
  ['hljs-literal', `${HIGHLIGHT_NAME_PREFIX}literal`],
  ['hljs-meta', `${HIGHLIGHT_NAME_PREFIX}meta`],
  ['hljs-number', `${HIGHLIGHT_NAME_PREFIX}number`],
  ['hljs-operator', `${HIGHLIGHT_NAME_PREFIX}operator`],
  ['hljs-variable', `${HIGHLIGHT_NAME_PREFIX}variable`],
  ['hljs-selector-attr', `${HIGHLIGHT_NAME_PREFIX}selector-attr`],
  ['hljs-selector-class', `${HIGHLIGHT_NAME_PREFIX}selector-class`],
  ['hljs-selector-id', `${HIGHLIGHT_NAME_PREFIX}selector-id`],
  ['hljs-regexp', `${HIGHLIGHT_NAME_PREFIX}regexp`],
  ['hljs-string', `${HIGHLIGHT_NAME_PREFIX}string`],
  ['hljs-built_in', `${HIGHLIGHT_NAME_PREFIX}built-in`],
  ['hljs-symbol', `${HIGHLIGHT_NAME_PREFIX}symbol`],
  ['hljs-comment', `${HIGHLIGHT_NAME_PREFIX}comment`],
  ['hljs-code', `${HIGHLIGHT_NAME_PREFIX}code`],
  ['hljs-formula', `${HIGHLIGHT_NAME_PREFIX}formula`],
  ['hljs-name', `${HIGHLIGHT_NAME_PREFIX}name`],
  ['hljs-quote', `${HIGHLIGHT_NAME_PREFIX}quote`],
  ['hljs-selector-tag', `${HIGHLIGHT_NAME_PREFIX}selector-tag`],
  ['hljs-selector-pseudo', `${HIGHLIGHT_NAME_PREFIX}selector-pseudo`],
  ['hljs-subst', `${HIGHLIGHT_NAME_PREFIX}subst`],
  ['hljs-section', `${HIGHLIGHT_NAME_PREFIX}section`],
  ['hljs-bullet', `${HIGHLIGHT_NAME_PREFIX}bullet`],
  ['hljs-addition', `${HIGHLIGHT_NAME_PREFIX}addition`],
  ['hljs-deletion', `${HIGHLIGHT_NAME_PREFIX}deletion`],
  ['hljs-punctuation', `${HIGHLIGHT_NAME_PREFIX}punctuation`],
  ['hljs-tag', `${HIGHLIGHT_NAME_PREFIX}tag`],
  ['hljs-link', `${HIGHLIGHT_NAME_PREFIX}link`],
  ['hljs-emphasis', `${HIGHLIGHT_NAME_PREFIX}emphasis`],
  ['hljs-strong', `${HIGHLIGHT_NAME_PREFIX}strong`],
]);

export interface HighlightSpan {
  start: number;
  end: number;
  highlightName: string;
}

export interface SliceSegment {
  start: number;
  end: number;
}

function getHighlightRegistry(): HighlightRegistry | null {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') {
    return null;
  }
  return CSS.highlights;
}

function resolveTokenHighlightName(classes: readonly unknown[], insideMeta: boolean): string | null {
  let primary: string | null = null;
  let hasClass = false;
  let hasInherited = false;
  let hasFunction = false;
  let hasLanguage = false;
  let hasConstant = false;

  for (const raw of classes) {
    if (typeof raw !== 'string') continue;
    if (raw === 'class_') hasClass = true;
    else if (raw === 'inherited__') hasInherited = true;
    else if (raw === 'function_') hasFunction = true;
    else if (raw === 'language_') hasLanguage = true;
    else if (raw === 'constant_') hasConstant = true;
    else if (SIMPLE_CLASS_TO_HIGHLIGHT.has(raw)) {
      primary = raw;
    }
  }

  if (!primary) return null;
  if (insideMeta && primary === 'hljs-keyword') return `${HIGHLIGHT_NAME_PREFIX}meta-keyword`;
  if (insideMeta && primary === 'hljs-string') return `${HIGHLIGHT_NAME_PREFIX}meta-string`;
  if (primary === 'hljs-title') {
    if (hasClass && hasInherited) return `${HIGHLIGHT_NAME_PREFIX}title-class-inherited`;
    if (hasClass) return `${HIGHLIGHT_NAME_PREFIX}title-class`;
    if (hasFunction) return `${HIGHLIGHT_NAME_PREFIX}title-function`;
    return `${HIGHLIGHT_NAME_PREFIX}title`;
  }
  if (primary === 'hljs-variable') {
    if (hasLanguage) return `${HIGHLIGHT_NAME_PREFIX}variable-language`;
    if (hasConstant) return `${HIGHLIGHT_NAME_PREFIX}variable-constant`;
    return `${HIGHLIGHT_NAME_PREFIX}variable`;
  }
  return SIMPLE_CLASS_TO_HIGHLIGHT.get(primary) ?? null;
}

export function buildLineStarts(text: string): number[] {
  if (text.length === 0) return [];
  const starts: number[] = [0];
  let cursor = 0;
  while (cursor < text.length) {
    const nl = text.indexOf('\n', cursor);
    if (nl === -1) break;
    cursor = nl + 1;
    if (cursor < text.length) starts.push(cursor);
  }
  return starts;
}

function lineBounds(textLength: number, lineStarts: readonly number[], lineIndex: number): [number, number] {
  const start = lineStarts[lineIndex] ?? 0;
  const end = lineIndex + 1 < lineStarts.length ? lineStarts[lineIndex + 1] : textLength;
  return [start, end];
}

export function computeHighlightSegments(
  textLength: number,
  lineStarts: readonly number[],
  firstVisibleLine: number,
  lastVisibleLine: number,
  overscanLines = VIEWPORT_OVERSCAN_LINES,
  maxLineChars = MAX_HIGHLIGHT_LINE_CHARS,
  maxSliceChars = MAX_VIEWPORT_SLICE_CHARS,
): SliceSegment[] {
  const lineCount = lineStarts.length;
  if (lineCount === 0 || textLength === 0) return [];

  const clampedFirst = Math.max(0, Math.min(firstVisibleLine, lineCount - 1));
  const clampedLast = Math.max(clampedFirst, Math.min(lastVisibleLine, lineCount - 1));

  const targetFirst = Math.max(0, clampedFirst - overscanLines);
  const targetLast = Math.min(lineCount - 1, clampedLast + overscanLines);

  let usedChars = 0;
  const selectedLines: number[] = [];

  for (let line = clampedFirst; line <= clampedLast; line += 1) {
    const [start, end] = lineBounds(textLength, lineStarts, line);
    const len = end - start;
    if (len > maxLineChars) continue;
    if (usedChars + len > maxSliceChars) break;
    usedChars += len;
    selectedLines.push(line);
  }

  for (let line = clampedFirst - 1; line >= targetFirst; line -= 1) {
    const [start, end] = lineBounds(textLength, lineStarts, line);
    const len = end - start;
    if (len > maxLineChars) break;
    if (usedChars + len > maxSliceChars) break;
    usedChars += len;
    selectedLines.push(line);
  }

  for (let line = clampedLast + 1; line <= targetLast; line += 1) {
    const [start, end] = lineBounds(textLength, lineStarts, line);
    const len = end - start;
    if (len > maxLineChars) break;
    if (usedChars + len > maxSliceChars) break;
    usedChars += len;
    selectedLines.push(line);
  }

  if (selectedLines.length === 0) return [];
  selectedLines.sort((a, b) => a - b);

  const segments: SliceSegment[] = [];
  let [segStart, segEnd] = lineBounds(textLength, lineStarts, selectedLines[0]);
  for (let i = 1; i < selectedLines.length; i += 1) {
    const [nextStart, nextEnd] = lineBounds(textLength, lineStarts, selectedLines[i]);
    if (nextStart === segEnd) {
      segEnd = nextEnd;
    } else {
      segments.push({ start: segStart, end: segEnd });
      segStart = nextStart;
      segEnd = nextEnd;
    }
  }
  segments.push({ start: segStart, end: segEnd });
  return segments;
}

export function extractHighlightSpans(
  language: string,
  slice: string,
  baseOffset = 0,
): HighlightSpan[] {
  if (!slice) return [];
  const root = highlightCodeToHast(language, slice);
  if (!root) return [];

  const spans: HighlightSpan[] = [];
  let offset = 0;

  const walk = (
    children: readonly RootContent[],
    currentName: string | null,
    insideMeta: boolean,
  ) => {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child.type === 'text') {
        const len = child.value.length;
        if (len > 0 && currentName) {
          const start = baseOffset + offset;
          const end = start + len;
          const last = spans[spans.length - 1];
          if (last && last.highlightName === currentName && last.end === start) {
            last.end = end;
          } else {
            spans.push({ start, end, highlightName: currentName });
          }
        }
        offset += len;
      } else if (child.type === 'element') {
        const className = child.properties?.className;
        const classes = Array.isArray(className) ? className : [];
        const isMeta = insideMeta || classes.includes('hljs-meta');
        const nextName = resolveTokenHighlightName(classes, insideMeta) ?? currentName;
        walk(child.children, nextName, isMeta);
      }
    }
  };

  walk(root.children, null, false);
  return spans;
}

class ViewportHighlightCoordinator {
  private readonly blockRanges = new Map<symbol, Map<string, AbstractRange[]>>();
  private readonly highlights = new Map<string, Highlight>();
  private styleEl: HTMLStyleElement | null = null;
  private themeObserver: MutationObserver | null = null;
  private styleSubscribers = 0;
  private pendingThemeRefresh = false;

  retainStyles(doc: Document): void {
    this.styleSubscribers += 1;
    if (this.styleSubscribers > 1) return;
    this.refreshThemeStyles(doc);
    if (typeof MutationObserver !== 'undefined' && doc.documentElement) {
      this.themeObserver = new MutationObserver(() => {
        if (this.pendingThemeRefresh) return;
        this.pendingThemeRefresh = true;
        queueMicrotask(() => {
          this.pendingThemeRefresh = false;
          if (this.styleSubscribers > 0) {
            this.refreshThemeStyles(doc);
          }
        });
      });
      this.themeObserver.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme', 'style'],
      });
    }
  }

  releaseStyles(): void {
    if (this.styleSubscribers <= 0) return;
    this.styleSubscribers -= 1;
    if (this.styleSubscribers === 0) {
      this.themeObserver?.disconnect();
      this.themeObserver = null;
      this.styleEl?.remove();
      this.styleEl = null;
    }
  }

  refreshThemeStyles(doc: Document): void {
    if (!doc.head || !doc.body || !getHighlightRegistry()) return;
    const view = doc.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return;

    const probeRoot = doc.createElement('code');
    probeRoot.className = 'hljs';
    probeRoot.setAttribute('aria-hidden', 'true');
    probeRoot.style.position = 'fixed';
    probeRoot.style.visibility = 'hidden';
    probeRoot.style.pointerEvents = 'none';
    probeRoot.style.width = '0';
    probeRoot.style.height = '0';
    probeRoot.style.overflow = 'hidden';

    const probeSpans: Array<{ spec: TokenSpec; span: HTMLSpanElement }> = [];
    for (const spec of TOKEN_SPECS) {
      const span = doc.createElement('span');
      span.className = spec.probeClass;
      if (spec.parentClass) {
        const parent = doc.createElement('span');
        parent.className = spec.parentClass;
        parent.appendChild(span);
        probeRoot.appendChild(parent);
      } else {
        probeRoot.appendChild(span);
      }
      probeSpans.push({ spec, span });
    }

    doc.body.appendChild(probeRoot);
    const rules: string[] = [];
    try {
      for (const { spec, span } of probeSpans) {
        const computed = view.getComputedStyle(span);
        const declarations: string[] = [];
        if (computed.color) {
          declarations.push(`color: ${computed.color};`);
        }
        if (
          spec.captureBackground &&
          computed.backgroundColor &&
          computed.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          computed.backgroundColor !== 'transparent'
        ) {
          declarations.push(`background-color: ${computed.backgroundColor};`);
        }
        if (declarations.length > 0) {
          rules.push(`::highlight(${spec.highlightName}) { ${declarations.join(' ')} }`);
        }
      }
    } finally {
      probeRoot.remove();
    }

    if (!this.styleEl || !this.styleEl.isConnected) {
      const existing = doc.head.querySelector<HTMLStyleElement>(`style[${STYLE_ATTR}]`);
      this.styleEl = existing ?? doc.createElement('style');
      this.styleEl.setAttribute(STYLE_ATTR, 'true');
      if (!this.styleEl.isConnected) doc.head.appendChild(this.styleEl);
    }
    this.styleEl.textContent = rules.join('\n');
  }

  setBlockRanges(blockId: symbol, nextByName: Map<string, AbstractRange[]>): void {
    const registry = getHighlightRegistry();
    if (!registry) return;

    const affected = new Set<string>();
    const prevByName = this.blockRanges.get(blockId);
    if (prevByName) {
      for (const name of prevByName.keys()) affected.add(name);
    }
    for (const name of nextByName.keys()) affected.add(name);

    if (nextByName.size === 0) {
      this.blockRanges.delete(blockId);
    } else {
      this.blockRanges.set(blockId, nextByName);
    }

    for (const name of affected) {
      const existing = this.highlights.get(name);
      const canMutateInPlace =
        existing !== undefined &&
        typeof existing.delete === 'function' &&
        typeof existing.size === 'number';

      if (canMutateInPlace) {
        const oldRanges = prevByName?.get(name);
        if (oldRanges) {
          for (const range of oldRanges) existing.delete(range);
        }
        const newRanges = nextByName.get(name);
        if (newRanges) {
          for (const range of newRanges) existing.add(range);
        }
        if (existing.size === 0) {
          registry.delete(name);
          this.highlights.delete(name);
        } else {
          registry.set(name, existing);
        }
        continue;
      }

      const rebuilt = new Highlight();
      rebuilt.priority = CODE_HIGHLIGHT_PRIORITY;
      let count = 0;
      for (const blockMap of this.blockRanges.values()) {
        const ranges = blockMap.get(name);
        if (!ranges) continue;
        for (const range of ranges) {
          rebuilt.add(range);
          count += 1;
        }
      }
      if (count === 0) {
        registry.delete(name);
        this.highlights.delete(name);
      } else {
        this.highlights.set(name, rebuilt);
        registry.set(name, rebuilt);
      }
    }
  }

  clearBlock(blockId: symbol): void {
    if (!this.blockRanges.has(blockId)) return;
    this.setBlockRanges(blockId, new Map());
  }
}

const coordinator = new ViewportHighlightCoordinator();

export function refreshViewportHighlightThemeStyles(doc: Document = document): void {
  coordinator.refreshThemeStyles(doc);
}

function findScrollAncestors(element: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = [];
  const view = element.ownerDocument.defaultView;
  let current = element.parentElement;
  while (current && current !== element.ownerDocument.body && current !== element.ownerDocument.documentElement) {
    if (view && typeof view.getComputedStyle === 'function') {
      const style = view.getComputedStyle(current);
      const overflowY = style.overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        ancestors.push(current);
      }
    }
    current = current.parentElement;
  }
  return ancestors;
}

function computeViewportBounds(
  doc: Document,
  scrollAncestors: readonly HTMLElement[],
): { top: number; bottom: number } {
  const winHeight = doc.defaultView?.innerHeight ?? 800;
  let top = 0;
  let bottom = winHeight;
  for (const ancestor of scrollAncestors) {
    const rect = ancestor.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.top > top) top = rect.top;
    if (rect.bottom < bottom) bottom = rect.bottom;
  }
  return { top, bottom };
}

function measureLineRect(
  probeRange: Range,
  textNode: Text,
  offset: number,
  textLength: number,
): DOMRect | null {
  if (typeof probeRange.getBoundingClientRect !== 'function') return null;
  const safeOffset = Math.max(0, Math.min(offset, textLength));
  const endOffset = Math.min(safeOffset + 1, textLength);
  probeRange.setStart(textNode, safeOffset);
  probeRange.setEnd(textNode, endOffset);
  const rect = probeRange.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0 && rect.top === 0 && rect.bottom === 0) {
    return null;
  }
  return rect;
}

function findVisibleLineRange(
  codeEl: HTMLElement,
  textNode: Text,
  lineStarts: readonly number[],
  viewportTop: number,
  viewportBottom: number,
): { firstLine: number; lastLine: number } | null {
  const lineCount = lineStarts.length;
  if (lineCount === 0) return null;

  const codeRect = codeEl.getBoundingClientRect();
  if (codeRect.height > 0) {
    if (
      codeRect.bottom < viewportTop - VIEWPORT_OVERSCAN_PX ||
      codeRect.top > viewportBottom + VIEWPORT_OVERSCAN_PX
    ) {
      return null;
    }
  }

  const textLength = textNode.data.length;
  const probeRange = codeEl.ownerDocument.createRange();
  const sampleFirst = measureLineRect(probeRange, textNode, lineStarts[0], textLength);
  const sampleLast = measureLineRect(probeRange, textNode, lineStarts[lineCount - 1], textLength);

  if (sampleFirst && sampleLast && sampleLast.bottom >= sampleFirst.top) {
    let lo = 0;
    let hi = lineCount - 1;
    let firstLine = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = measureLineRect(probeRange, textNode, lineStarts[mid], textLength);
      if (!rect) {
        firstLine = mid;
        break;
      }
      if (rect.bottom < viewportTop) {
        lo = mid + 1;
        firstLine = lo;
      } else {
        firstLine = mid;
        hi = mid - 1;
      }
    }

    lo = Math.min(firstLine, lineCount - 1);
    hi = lineCount - 1;
    let lastLine = lo;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = measureLineRect(probeRange, textNode, lineStarts[mid], textLength);
      if (!rect) {
        lastLine = mid;
        break;
      }
      if (rect.top <= viewportBottom) {
        lastLine = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return {
      firstLine: Math.max(0, Math.min(firstLine, lineCount - 1)),
      lastLine: Math.max(0, Math.min(Math.max(firstLine, lastLine), lineCount - 1)),
    };
  }

  if (codeRect.height <= 0) {
    return { firstLine: 0, lastLine: Math.min(lineCount - 1, VIEWPORT_OVERSCAN_LINES * 2) };
  }

  const topRatio = Math.max(0, Math.min(1, (viewportTop - codeRect.top) / codeRect.height));
  const bottomRatio = Math.max(topRatio, Math.min(1, (viewportBottom - codeRect.top) / codeRect.height));
  return {
    firstLine: Math.min(lineCount - 1, Math.floor(topRatio * lineCount)),
    lastLine: Math.min(lineCount - 1, Math.ceil(bottomRatio * lineCount)),
  };
}

function createTextAbstractRange(
  doc: Document,
  textNode: Text,
  startOffset: number,
  endOffset: number,
): AbstractRange | null {
  const max = textNode.data.length;
  if (startOffset < 0 || endOffset <= startOffset || endOffset > max) return null;
  if (typeof StaticRange === 'function') {
    try {
      return new StaticRange({
        startContainer: textNode,
        startOffset,
        endContainer: textNode,
        endOffset,
      });
    } catch {
      return null;
    }
  }
  const range = doc.createRange();
  range.setStart(textNode, startOffset);
  range.setEnd(textNode, endOffset);
  return range;
}

function findSingleTextNode(codeEl: HTMLElement): Text | null {
  if (codeEl.childNodes.length === 1 && codeEl.firstChild?.nodeType === 3) {
    return codeEl.firstChild as Text;
  }
  return null;
}

export function useViewportCodeHighlight(
  codeRef: RefObject<HTMLElement | null>,
  language: string | undefined,
  codeText: string,
): void {
  const blockIdRef = useRef<symbol | null>(null);
  if (blockIdRef.current === null) {
    blockIdRef.current = Symbol('viewport-code-highlight');
  }

  useEffect(() => {
    const blockId = blockIdRef.current!;
    const codeEl = codeRef.current;
    if (!language || !codeEl || !getHighlightRegistry()) {
      coordinator.clearBlock(blockId);
      return;
    }

    const doc = codeEl.ownerDocument;
    coordinator.retainStyles(doc);

    const scrollAncestors = findScrollAncestors(codeEl);
    let lineStarts: number[] | null = null;
    let cachedText = '';
    let lastWindowKey = '';
    let intersecting = true;
    let rafId: number | null = null;
    let disposed = false;

    const runUpdate = () => {
      rafId = null;
      if (disposed) return;
      if (!intersecting) {
        if (lastWindowKey !== 'offscreen') {
          lastWindowKey = 'offscreen';
          coordinator.clearBlock(blockId);
        }
        return;
      }

      const textNode = findSingleTextNode(codeEl);
      if (!textNode) {
        lastWindowKey = '';
        coordinator.clearBlock(blockId);
        return;
      }

      const text = textNode.data;
      if (!lineStarts || cachedText !== text) {
        lineStarts = buildLineStarts(text);
        cachedText = text;
        lastWindowKey = '';
      }

      const { top, bottom } = computeViewportBounds(doc, scrollAncestors);
      const visible = findVisibleLineRange(codeEl, textNode, lineStarts, top, bottom);
      if (!visible) {
        if (lastWindowKey !== 'offscreen') {
          lastWindowKey = 'offscreen';
          coordinator.clearBlock(blockId);
        }
        return;
      }

      const segments = computeHighlightSegments(
        text.length,
        lineStarts,
        visible.firstLine,
        visible.lastLine,
      );
      const windowKey = segments.map((seg) => `${seg.start}:${seg.end}`).join(',');
      if (windowKey === lastWindowKey) return;
      lastWindowKey = windowKey;

      const rangesByName = new Map<string, AbstractRange[]>();
      for (const segment of segments) {
        const slice = text.slice(segment.start, segment.end);
        const spans = extractHighlightSpans(language, slice, segment.start);
        for (const span of spans) {
          const range = createTextAbstractRange(doc, textNode, span.start, span.end);
          if (!range) continue;
          let bucket = rangesByName.get(span.highlightName);
          if (!bucket) {
            bucket = [];
            rangesByName.set(span.highlightName, bucket);
          }
          bucket.push(range);
        }
      }

      coordinator.setBlockRanges(blockId, rangesByName);
    };

    const scheduleUpdate = () => {
      if (disposed || rafId !== null) return;
      const raf = doc.defaultView?.requestAnimationFrame;
      if (typeof raf === 'function') {
        rafId = raf(runUpdate);
      } else {
        runUpdate();
      }
    };

    let intersectionObserver: IntersectionObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let listeningScroll = false;

    const attachScrollListeners = () => {
      if (listeningScroll) return;
      listeningScroll = true;
      for (const ancestor of scrollAncestors) {
        ancestor.addEventListener('scroll', scheduleUpdate, { passive: true });
      }
      doc.defaultView?.addEventListener('scroll', scheduleUpdate, { passive: true });
      doc.defaultView?.addEventListener('resize', scheduleUpdate, { passive: true });
    };

    const detachScrollListeners = () => {
      if (!listeningScroll) return;
      listeningScroll = false;
      for (const ancestor of scrollAncestors) {
        ancestor.removeEventListener('scroll', scheduleUpdate);
      }
      doc.defaultView?.removeEventListener('scroll', scheduleUpdate);
      doc.defaultView?.removeEventListener('resize', scheduleUpdate);
    };

    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          intersecting = entry.isIntersecting;
          if (intersecting) {
            attachScrollListeners();
            scheduleUpdate();
          } else {
            detachScrollListeners();
            scheduleUpdate();
          }
        },
        {
          root: scrollAncestors[0] ?? null,
          rootMargin: `${VIEWPORT_OVERSCAN_PX}px 0px`,
        },
      );
      intersectionObserver.observe(codeEl);
    }

    attachScrollListeners();

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleUpdate);
      resizeObserver.observe(codeEl);
      if (scrollAncestors[0]) resizeObserver.observe(scrollAncestors[0]);
    }

    runUpdate();

    return () => {
      disposed = true;
      if (rafId !== null) {
        doc.defaultView?.cancelAnimationFrame?.(rafId);
        rafId = null;
      }
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      detachScrollListeners();
      coordinator.clearBlock(blockId);
      coordinator.releaseStyles();
    };
  }, [codeRef, language, codeText]);
}

function appendHastNodes(doc: Document, parent: Node, children: readonly RootContent[]): void {
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.type === 'text') {
      parent.appendChild(doc.createTextNode(child.value));
    } else if (child.type === 'element') {
      const span = doc.createElement('span');
      const className = child.properties?.className;
      if (Array.isArray(className) && className.length > 0) {
        span.className = className.map(String).join(' ');
      }
      appendHastNodes(doc, span, child.children);
      parent.appendChild(span);
    }
  }
}

export function materializeViewportCodeHighlights(root: HTMLElement): void {
  const selector = `code[${VIEWPORT_HIGHLIGHT_ATTR}]`;
  const targets: HTMLElement[] = [];
  if (root.matches(selector)) {
    targets.push(root);
  }
  root.querySelectorAll<HTMLElement>(selector).forEach((el) => targets.push(el));
  if (targets.length === 0) return;

  const doc = root.ownerDocument;
  for (const codeEl of targets) {
    const language = codeEl.getAttribute(VIEWPORT_HIGHLIGHT_ATTR);
    codeEl.removeAttribute(VIEWPORT_HIGHLIGHT_ATTR);
    if (!language || codeEl.querySelector('span')) continue;
    const codeText = codeEl.textContent ?? '';
    if (codeText.length === 0 || codeText.length > MAX_EXPORT_MATERIALIZE_CHARS) continue;
    const hastRoot = highlightCodeToHast(language, codeText);
    if (!hastRoot) continue;
    const fragment = doc.createDocumentFragment();
    appendHastNodes(doc, fragment, hastRoot.children);
    codeEl.replaceChildren(fragment);
  }
}
