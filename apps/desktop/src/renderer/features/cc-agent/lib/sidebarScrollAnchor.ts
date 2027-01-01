export const SIDEBAR_SCROLL_KEY_ATTR = 'data-scroll-key';

export const USER_SCROLL_SETTLE_MS = 150;

export const INTERACTION_ANCHOR_MS = 600;

export const SORT_SETTLE_MS = 1_000;

export const COLLAPSE_TRANSITION_PROPERTY = 'grid-template-rows';

export const TRANSITION_ANCHOR_MAX_MS = 1_000;

export interface ScrollAnchorRow {
  key: string;
  top: number;
  bottom: number;
  clip?: { top: number; bottom: number };
}

export interface ScrollAnchorInput {
  visibleRows: readonly ScrollAnchorRow[];
  topsAfter: ReadonlyMap<string, number>;
  viewportHeight: number;
  pointerOffset: number | null;
  preferredKey: string | null;
}

export function scrollAnchorShift(input: ScrollAnchorInput): number | null {
  const { visibleRows, topsAfter, viewportHeight, pointerOffset, preferredKey } = input;
  const shiftOf = (row: ScrollAnchorRow) => topsAfter.get(row.key)! - row.top;
  const persisting = visibleRows.filter((row) => topsAfter.has(row.key));
  if (persisting.length === 0) return null;
  const preferred = preferredKey === null ? undefined : persisting.find((row) => row.key === preferredKey);
  if (preferred) return shiftOf(preferred);
  const weightByShift = new Map<number, number>();
  const visibleTop = (row: ScrollAnchorRow) => Math.max(row.top, row.clip?.top ?? row.top, 0);
  const visibleBottom = (row: ScrollAnchorRow) => Math.min(row.bottom, row.clip?.bottom ?? row.bottom, viewportHeight);
  for (const row of persisting) {
    const shift = Math.round(shiftOf(row));
    const visibleHeight = Math.max(0, visibleBottom(row) - visibleTop(row));
    weightByShift.set(shift, (weightByShift.get(shift) ?? 0) + visibleHeight);
  }
  const underPointer =
    pointerOffset === null
      ? undefined
      : persisting.find((row) => visibleTop(row) <= pointerOffset && pointerOffset < visibleBottom(row));
  const firstFullyVisible = persisting.find((row) => row.top === visibleTop(row) && row.bottom === visibleBottom(row));
  const tieOrder = [underPointer, firstFullyVisible, ...persisting].filter(
    (row): row is ScrollAnchorRow => row !== undefined,
  );
  let best = tieOrder[0];
  let bestWeight = weightByShift.get(Math.round(shiftOf(best)))!;
  for (const row of tieOrder) {
    const weight = weightByShift.get(Math.round(shiftOf(row)))!;
    if (weight > bestWeight) {
      best = row;
      bestWeight = weight;
    }
  }
  return shiftOf(best);
}

export function correctedScrollTop(input: { scrollTop: number; shift: number; maxScrollTop: number }): number {
  const target = input.scrollTop + input.shift;
  return Math.min(Math.max(target, 0), Math.max(input.maxScrollTop, 0));
}

export function isScrolledToTop(scrollTop: number): boolean {
  return scrollTop <= 1;
}

export interface SidebarScrollSnapshot {
  visibleRows: ScrollAnchorRow[];
  elements: ReadonlyMap<string, Element>;
  scrollTop: number;
  viewportHeight: number;
  pointerOffset: number | null;
  preferredKey: string | null;
}

let programmaticScrollAt = Number.NEGATIVE_INFINITY;
let programmaticScrollSeq = 0;

export function noteSidebarProgrammaticScroll(): void {
  programmaticScrollAt = performance.now();
  programmaticScrollSeq += 1;
}

export function sidebarProgrammaticScrollAt(): number {
  return programmaticScrollAt;
}

export function sidebarProgrammaticScrollSeq(): number {
  return programmaticScrollSeq;
}

const INTERACTIVE_ANCHOR_SELECTOR = 'button, [role="button"], a[href], summary';
const SECTION_CLIP_SELECTOR = '[data-sidebar-section-clip]';

function keyedRows(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>(`[${SIDEBAR_SCROLL_KEY_ATTR}]`));
}

function renderedRect(list: HTMLElement, element: Element): DOMRect | null {
  if (!element.isConnected || !list.contains(element)) return null;
  const hidden = element.closest('[aria-hidden="true"],[hidden]');
  if (hidden && list.contains(hidden)) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return rect;
}

function measureSidebarRow(list: HTMLElement, listTop: number) {
  const clips = new Map<Element, DOMRect>();
  return (element: Element): Omit<ScrollAnchorRow, 'key'> | null => {
    const rect = renderedRect(list, element);
    if (!rect) return null;
    let top = rect.top;
    let bottom = rect.bottom;
    let ancestor = element.parentElement?.closest(SECTION_CLIP_SELECTOR);
    while (ancestor && ancestor !== list && list.contains(ancestor)) {
      let clip = clips.get(ancestor);
      if (!clip) {
        clip = ancestor.getBoundingClientRect();
        clips.set(ancestor, clip);
      }
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
      if (bottom <= top) return null;
      ancestor = ancestor.parentElement?.closest(SECTION_CLIP_SELECTOR);
    }
    return {
      top: rect.top - listTop,
      bottom: rect.bottom - listTop,
      clip: top === rect.top && bottom === rect.bottom ? undefined : { top: top - listTop, bottom: bottom - listTop },
    };
  };
}

function matchesFocusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

export function sidebarInteractionAnchor(list: HTMLElement, target: Element): Element | null {
  const anchor =
    target.closest(`[${SIDEBAR_SCROLL_KEY_ATTR}]`) ?? target.closest(INTERACTIVE_ANCHOR_SELECTOR);
  return anchor && anchor !== list && list.contains(anchor) ? anchor : null;
}

export function focusedSidebarAnchor(list: HTMLElement): Element | null {
  const active = list.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || active === list || !list.contains(active)) return null;
  const editing =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active.isContentEditable;
  if (!editing && !matchesFocusVisible(active)) return null;
  const row = active.closest(`[${SIDEBAR_SCROLL_KEY_ATTR}]`);
  return row && list.contains(row) ? row : null;
}

const COARSE_SCAN_MIN_ROWS = 48;
const BELOW_VIEWPORT_STOP_STREAK = 4;
const PAINT_ONLY_SIMPLE_VARIANT = /^(?:hover|focus|focus-visible|active|enabled|dark|group-hover(?:\/[\w-]+)?|data-\[[^\]]+\])$/;
const PAINT_ONLY_CLASS_TOKEN =
  /^!?(?:bg-|shadow(?:$|-[^\s]+)|ring(?:$|-[^\s]+)|opacity-|saturate-|fill-|stroke-|border-(?:sidebar-|foreground|muted-foreground|primary|secondary|accent|destructive|transparent|current|\[var\(--|\[color-mix\()|text-(?:foreground|muted-foreground|sidebar-|primary|secondary|accent|destructive|white|black|transparent|current|\[var\(--|\[color-mix\()|\[--(?:task-tag-ring-bg|button-face-bg):[^\]]+\]$)/;

function splitVariantPrefix(token: string): string | null {
  let cursor = 0;
  while (cursor < token.length) {
    let depth = 0;
    let colon = -1;
    for (let i = cursor; i < token.length; i += 1) {
      const ch = token[i];
      if (ch === '[') depth += 1;
      else if (ch === ']' && depth > 0) depth -= 1;
      else if (ch === ':' && depth === 0) {
        colon = i;
        break;
      }
    }
    if (colon === -1) return token.slice(cursor);
    const variant = token.slice(cursor, colon);
    const allowedArbitrary = variant.startsWith('[&') && variant.endsWith(']');
    if (!allowedArbitrary && !PAINT_ONLY_SIMPLE_VARIANT.test(variant)) return null;
    cursor = colon + 1;
  }
  return null;
}

function isPaintOnlyClassToken(token: string): boolean {
  const base = splitVariantPrefix(token);
  return base !== null && PAINT_ONLY_CLASS_TOKEN.test(base);
}

function isPaintOnlyClassMutation(previousClass: string, nextClass: string): boolean {
  if (previousClass === nextClass) return true;
  const prevTokens = new Set(previousClass.trim().split(/\s+/).filter(Boolean));
  const nextTokens = new Set(nextClass.trim().split(/\s+/).filter(Boolean));
  for (const token of prevTokens) {
    if (!nextTokens.has(token) && !isPaintOnlyClassToken(token)) return false;
  }
  for (const token of nextTokens) {
    if (!prevTokens.has(token) && !isPaintOnlyClassToken(token)) return false;
  }
  return true;
}

export function hasSidebarLayoutMutation(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === 'childList' || record.type === 'characterData') return true;
    if (record.type !== 'attributes') return true;
    if (record.attributeName !== 'class') return true;
    if (!(record.target instanceof Element)) return true;
    const nextClass = record.target.getAttribute('class') ?? '';
    if (!isPaintOnlyClassMutation(record.oldValue ?? '', nextClass)) return true;
  }
  return false;
}

export function captureSidebarScrollSnapshot(
  list: HTMLElement,
  input: { pointerClientY: number | null; preferredElement: Element | null },
): SidebarScrollSnapshot | null {
  const scrollTop = list.scrollTop;
  if (isScrolledToTop(scrollTop)) return null;
  const listTop = list.getBoundingClientRect().top;
  const viewportHeight = list.clientHeight;
  const visibleRows: ScrollAnchorRow[] = [];
  const elements = new Map<string, Element>();
  const capturedElements = new Set<Element>();
  const measure = measureSidebarRow(list, listTop);
  let preferredKey: string | null = null;
  const recordVisible = (element: Element, row: Omit<ScrollAnchorRow, 'key'>) => {
    if (capturedElements.has(element)) return;
    if ((row.clip?.bottom ?? row.bottom) <= 0 || (row.clip?.top ?? row.top) >= viewportHeight) return;
    const key = String(visibleRows.length);
    capturedElements.add(element);
    elements.set(key, element);
    visibleRows.push({ key, ...row });
    if (element === input.preferredElement) preferredKey = key;
  };
  const rows = keyedRows(list);
  let startIndex = 0;
  if (rows.length > COARSE_SCAN_MIN_ROWS) {
    const stride = Math.max(8, Math.floor(Math.sqrt(rows.length)));
    for (let probe = stride - 1; probe < rows.length; probe += stride) {
      const measured = measure(rows[probe]);
      if (!measured) continue;
      if ((measured.clip?.bottom ?? measured.bottom) <= 0) {
        startIndex = probe + 1;
      } else {
        break;
      }
    }
  }
  let belowViewportStreak = 0;
  for (let i = startIndex; i < rows.length; i += 1) {
    const element = rows[i];
    const row = measure(element);
    if (!row) continue;
    const visibleTop = row.clip?.top ?? row.top;
    const visibleBottom = row.clip?.bottom ?? row.bottom;
    if (visibleBottom <= 0) {
      belowViewportStreak = 0;
      continue;
    }
    if (visibleTop >= viewportHeight) {
      if (row.top >= viewportHeight) {
        belowViewportStreak += 1;
        if (belowViewportStreak >= BELOW_VIEWPORT_STOP_STREAK) break;
      }
      continue;
    }
    belowViewportStreak = 0;
    recordVisible(element, row);
  }
  const preferred = input.preferredElement;
  if (preferred && !capturedElements.has(preferred)) {
    const row = measure(preferred);
    if (row) recordVisible(preferred, row);
  }
  if (visibleRows.length === 0) return null;
  return {
    visibleRows,
    elements,
    scrollTop,
    viewportHeight,
    pointerOffset: input.pointerClientY === null ? null : input.pointerClientY - listTop,
    preferredKey,
  };
}

export function sidebarScrollCorrection(list: HTMLElement, snapshot: SidebarScrollSnapshot): number | null {
  const listTop = list.getBoundingClientRect().top;
  const measure = measureSidebarRow(list, listTop);
  let shift: number | null = null;
  if (snapshot.preferredKey !== null) {
    const preferredElement = snapshot.elements.get(snapshot.preferredKey);
    const preferredRow = preferredElement
      ? snapshot.visibleRows.find((row) => row.key === snapshot.preferredKey)
      : undefined;
    if (preferredElement && preferredRow) {
      const measured = measure(preferredElement);
      if (measured) shift = measured.top - preferredRow.top;
    }
  }
  if (shift === null) {
    const topsAfter = new Map<string, number>();
    for (const [key, element] of snapshot.elements) {
      const row = measure(element);
      if (row) topsAfter.set(key, row.top);
    }
    shift = scrollAnchorShift({
      visibleRows: snapshot.visibleRows,
      topsAfter,
      viewportHeight: snapshot.viewportHeight,
      pointerOffset: snapshot.pointerOffset,
      preferredKey: snapshot.preferredKey,
    });
  }
  if (shift === null || Math.abs(shift) < 1) return null;
  const next = correctedScrollTop({
    scrollTop: list.scrollTop,
    shift,
    maxScrollTop: list.scrollHeight - list.clientHeight,
  });
  return Math.abs(next - list.scrollTop) < 1 ? null : next;
}
