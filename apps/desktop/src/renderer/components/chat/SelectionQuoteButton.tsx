import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquarePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { composerDraftKeyForRightSidebarSession } from '@/features/cc-agent/newMakerDraftRightSidebar';
import { useSelectionMenuPlacement, type SelectionMenuPlacement } from '@/hooks/useChatLayoutPreference';
import { PluginUiSelectionActions } from '@/cindy-brain/PluginUiContributions';
import type { ChatQuote } from '@/lib/chatQuotes';
import { appendQuoteToDraft } from '@/lib/composerDraftStore';
import { CHAT_SELECTION_EXCLUDE_SELECTOR, hasChatSelectionGap, isChatSelectionRow } from './chatSelectionClipboard';

const QUOTE_MAX_CHARS = 4000;
const SELECTION_MAX_CHARS = 128000;

interface SelectionAnchor {
  text: string;
  selection: string | null;
  x: number;
  edge: DOMRect;
  bounds: RectBounds;
}

const BUTTON_GAP_PX = 8;
const BUTTON_HEIGHT_ESTIMATE_PX = 28;
const BUTTON_MIN_TOP_PX = 44;
const BUTTON_EDGE_MARGIN_PX = 8;

interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function getSelectionDirection(selection: Selection): 'forward' | 'backward' {
  if (!selection.anchorNode || !selection.focusNode) return 'forward';
  if (selection.anchorNode === selection.focusNode) {
    return selection.focusOffset >= selection.anchorOffset ? 'forward' : 'backward';
  }

  const position = selection.anchorNode.compareDocumentPosition(selection.focusNode);
  if (position & Node.DOCUMENT_POSITION_FOLLOWING) return 'forward';
  if (position & Node.DOCUMENT_POSITION_PRECEDING) return 'backward';
  return 'forward';
}

function getRectBounds(rects: readonly DOMRect[]): RectBounds | null {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;

  for (const rect of rects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }

  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return null;
  }

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

function getFloatingAnchor(selection: Selection, range: Range): Omit<SelectionAnchor, 'text' | 'selection'> | null {
  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 && rect.height > 0,
  );
  if (rects.length === 0) return null;

  const bounds = getRectBounds(rects);
  if (!bounds) return null;

  const direction = getSelectionDirection(selection);
  const edgeRect = direction === 'forward' ? rects[rects.length - 1] : rects[0];
  if (!edgeRect) return null;

  return {
    x: direction === 'forward' ? edgeRect.right : edgeRect.left,
    edge: edgeRect,
    bounds,
  };
}

const scopeSelector = '[data-selection-quote-scope]';
const bodySelector = '[data-selection-quote-body]';

function getMenuTop({ edge, bounds }: SelectionAnchor, placement: SelectionMenuPlacement, height: number): number {
  const maxTop = Math.max(BUTTON_MIN_TOP_PX, window.innerHeight - height - BUTTON_EDGE_MARGIN_PX);
  if (placement === 'below') {
    const below = bounds.bottom + BUTTON_GAP_PX;
    if (below <= maxTop) return below;
    const above = bounds.top - BUTTON_GAP_PX - height;
    if (above >= BUTTON_MIN_TOP_PX) return above;
  }

  const above = edge.top - BUTTON_GAP_PX - height;
  const below = edge.bottom + BUTTON_GAP_PX;
  const lowerEdge = edge.top + edge.height / 2 > bounds.top + bounds.height / 2;
  return clamp((lowerEdge && below <= maxTop) || above < BUTTON_MIN_TOP_PX ? below : above, BUTTON_MIN_TOP_PX, maxTop);
}

function isAssistantBodySelection(range: Range, container: HTMLElement): boolean {
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  const startBody = start?.closest(bodySelector);
  const endBody = end?.closest(bodySelector);
  return !!startBody && startBody === endBody &&
    startBody.getAttribute('data-selection-quote-role') === 'assistant' &&
    container.contains(startBody);
}

function readQuoteText(selection: Selection, range: Range): string {
  const common = range.commonAncestorContainer;
  const element = common instanceof Element ? common : common.parentElement;
  if (!element) return '';
  if (element.closest(bodySelector) || (
    !element.closest(scopeSelector)
    && !Array.from(element.querySelectorAll(scopeSelector)).some(node => range.intersectsNode(node))
  )) return selection.toString();
  return readSelectionRangeText(range);
}

export function readSelectionRangeText(range: Range): string {
  const common = range.commonAncestorContainer;
  let text = '';
  let pendingBreaks = 0;
  let pendingSpace = false;
  let tableRow: { separator: string; inCell: boolean } | null = null;
  const selectability = new WeakMap<Element, boolean>();
  const canSelect = (el: Element): boolean => {
    const cached = selectability.get(el);
    if (cached !== undefined) return cached;
    const value = getComputedStyle(el).userSelect;
    const selectable = value === 'none' ? false
      : value === 'text' || value === 'all' || !el.parentElement ? true : canSelect(el.parentElement);
    selectability.set(el, selectable);
    return selectable;
  };
  const append = (value: string) => {
    if (!value) return;
    if (text && pendingBreaks) {
      const trailing = text.match(/\n*$/)![0].length;
      const leading = value.match(/^\n*/)![0].length;
      text += '\n'.repeat(Math.max(0, pendingBreaks - trailing - leading));
    }
    if (tableRow?.inCell) {
      text += tableRow.separator;
      tableRow.separator = '';
    }
    if (pendingSpace && text && !/\s$/.test(text) && !/^\s/.test(value)) text += ' ';
    text += value;
    pendingBreaks = 0;
    pendingSpace = false;
  };
  const visit = (node: Node, parentStyle?: CSSStyleDeclaration) => {
    if (!range.intersectsNode(node)) return;
    const el = node instanceof Element ? node : node.parentElement;
    if (!el) return;
    if (el.closest(CHAT_SELECTION_EXCLUDE_SELECTOR)) return;
    if (el.closest(scopeSelector) && !el.closest(bodySelector) && !el.querySelector(bodySelector)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (!canSelect(el)) return;
      const value = node.textContent ?? '';
      append(value.slice(node === range.startContainer ? range.startOffset : 0,
        node === range.endContainer ? range.endOffset : value.length));
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.matches('.katex-mathml, input, textarea, select')) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    if (node.tagName === 'BR') { if (canSelect(node)) append('\n'); return; }
    const rowItem = style.display === 'block' && parentStyle && isChatSelectionRow(parentStyle);
    const breaks = node.tagName === 'P' ? 2 : rowItem ? 0
      : /^(block|flex|grid|list-item|table|table-row)$/.test(style.display) ? 1 : 0;
    const outerRow = tableRow;
    if (style.display === 'table-row') tableRow = { separator: '', inCell: false };
    if (style.display === 'table-cell' && tableRow) tableRow.inCell = true;
    pendingBreaks = Math.max(pendingBreaks, breaks);
    if (node.tagName === 'DETAILS' && !node.hasAttribute('open')) {
      const summary = Array.from(node.children).find(child => child.tagName === 'SUMMARY');
      if (summary) visit(summary, style);
    } else if (hasChatSelectionGap(style) && !node.closest('.katex-html')) {
      const outerSpace = pendingSpace;
      let selectedChild = false;
      node.childNodes.forEach(child => {
        const before = text.length;
        pendingSpace ||= selectedChild;
        visit(child, style);
        selectedChild ||= text.length > before;
      });
      pendingSpace = selectedChild ? false : outerSpace;
    } else {
      node.childNodes.forEach(child => visit(child, style));
    }
    pendingBreaks = Math.max(pendingBreaks, breaks);
    if (style.display === 'table-cell' && tableRow) {
      if (canSelect(node)) tableRow.separator += '\t';
      tableRow.inCell = false;
    }
    tableRow = outerRow;
  };
  visit(common, common.parentElement ? getComputedStyle(common.parentElement) : undefined);
  return text;
}

interface SelectionRangeKey {
  range: Range;
  anchorNode: Node;
  anchorOffset: number;
  focusNode: Node;
  focusOffset: number;
}

function dropEmptyTail(range: Range, container: HTMLElement): Range {
  if (range.endOffset > 0 || !container.contains(range.startContainer) || container.contains(range.endContainer)) return range;
  const inside = range.cloneRange();
  inside.setEnd(container, container.childNodes.length);
  return inside;
}

function readSelectionRangeKey(selection: Selection | null): SelectionRangeKey | null {
  if (!selection?.anchorNode || !selection.focusNode || selection.isCollapsed || selection.rangeCount === 0) return null;
  return {
    range: selection.getRangeAt(0),
    anchorNode: selection.anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode: selection.focusNode,
    focusOffset: selection.focusOffset,
  };
}

function sameSelectionRangeKey(a: SelectionRangeKey | null, b: SelectionRangeKey | null): boolean {
  return Boolean(
    a && b &&
    a.range === b.range &&
    a.anchorNode === b.anchorNode &&
    a.anchorOffset === b.anchorOffset &&
    a.focusNode === b.focusNode &&
    a.focusOffset === b.focusOffset,
  );
}

function clearSelectionInContainer(container: HTMLElement | null): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !container) return;
  const range = dropEmptyTail(sel.getRangeAt(0), container);
  if (container.contains(range.startContainer) && container.contains(range.endContainer)) {
    sel.removeAllRanges();
  }
}

export function SelectionQuoteButton({
  sessionId,
  draftKey = sessionId,
  containerRef,
  dismissOnCopy = false,
  sourcePath,
  getQuoteText,
  getQuoteMetadata,
  onAddToChat,
  onAskInSideChat,
}: {
  onAddToChat?: () => void;
  onAskInSideChat?: (quote: string) => Promise<boolean>;
  sessionId: string;
  draftKey?: string;
  dismissOnCopy?: boolean;
  sourcePath?: string;
  getQuoteText?: () => string | null;
  getQuoteMetadata?: () => Pick<ChatQuote, 'startLine' | 'endLine'> | null;
  containerRef: React.RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const placement = useSelectionMenuPlacement();
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  const [openingSideChat, setOpeningSideChat] = useState(false);
  const pillRef = useRef<HTMLDivElement>(null);
  const [pillSize, setPillSize] = useState({ width: 200, height: BUTTON_HEIGHT_ESTIMATE_PX });
  useLayoutEffect(() => {
    if (!anchor || !pillRef.current) return;
    const { width, height } = pillRef.current.getBoundingClientRect();
    setPillSize(size => size.width === width && size.height === height ? size : { width, height });
  }, [anchor, openingSideChat, onAskInSideChat, t]);
  const anchorRef = useRef<SelectionAnchor | null>(null);
  anchorRef.current = anchor;
  const pointerOriginRef = useRef<'idle' | 'inside' | 'outside'>('idle');
  const dismissedSelectionRef = useRef<SelectionRangeKey | null>(null);

  const commitQuote = useCallback((selectionAnchor: SelectionAnchor) => {
    const text =
      selectionAnchor.text.length > QUOTE_MAX_CHARS
        ? `${selectionAnchor.text.slice(0, QUOTE_MAX_CHARS)}…`
        : selectionAnchor.text;
    const metadata = getQuoteMetadata?.() ?? null;
    if (onAddToChat) onAddToChat();
    else appendQuoteToDraft(
      composerDraftKeyForRightSidebarSession(draftKey),
      sourcePath ? { text, sourcePath, ...(metadata ?? {}) } : { text },
    );
    window.getSelection()?.removeAllRanges();
    dismissedSelectionRef.current = null;
    setAnchor(null);
  }, [draftKey, getQuoteMetadata, onAddToChat, sourcePath]);

  const dismissSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    dismissedSelectionRef.current = null;
    setAnchor(null);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    return () => {
      clearSelectionInContainer(containerRef.current ?? container);
      pointerOriginRef.current = 'idle';
      dismissedSelectionRef.current = null;
      setAnchor(null);
    };
  }, [sessionId, draftKey, containerRef, sourcePath]);

  useEffect(() => {
    const readSelectionInStream = (): SelectionAnchor | null => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const container = containerRef.current;
      if (!container) return null;
      const range = dropEmptyTail(sel.getRangeAt(0), container);
      if (
        !container.contains(range.startContainer) ||
        !container.contains(range.endContainer)
      ) {
        return null;
      }
      const raw = getQuoteText?.() ?? readQuoteText(sel, range);
      if (!raw.trim()) return null;
      const text = raw.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
      const floatingAnchor = getFloatingAnchor(sel, range);
      if (!floatingAnchor) return null;
      const selection = isAssistantBodySelection(range, container)
        ? text.slice(0, SELECTION_MAX_CHARS) : null;

      return { text, selection, ...floatingAnchor };
    };

    let selectionFrame: { id: number; startedInStream: boolean } | null = null;
    let selectionAtMouseDown: SelectionRangeKey | null = null;
    const cancelSelectionFrame = () => {
      if (!selectionFrame) return;
      cancelAnimationFrame(selectionFrame.id);
      selectionFrame = null;
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && pillRef.current?.contains(target)) return;
      const currentContainer = containerRef.current;
      const insideContainer = Boolean(target && currentContainer?.contains(target));
      pointerOriginRef.current = insideContainer ? 'inside' : 'outside';
      cancelSelectionFrame();
      selectionAtMouseDown = readSelectionRangeKey(window.getSelection());
      if (!insideContainer) {
        dismissedSelectionRef.current = selectionAtMouseDown;
        setAnchor(null);
      }
    };
    const onMouseUp = (event: MouseEvent) => {
      const origin = pointerOriginRef.current;
      pointerOriginRef.current = 'idle';
      const target = event.target instanceof Node ? event.target : null;
      if (target && pillRef.current?.contains(target)) return;
      const currentContainer = containerRef.current;
      const targetInsideContainer = Boolean(target && currentContainer?.contains(target));
      if (origin === 'outside' && !targetInsideContainer) return;
      cancelSelectionFrame();
      const frameId = requestAnimationFrame(() => {
        selectionFrame = null;
        const previousSelection = origin === 'inside' ? selectionAtMouseDown : null;
        selectionAtMouseDown = null;
        const currentSelection = readSelectionRangeKey(window.getSelection());
        if (sameSelectionRangeKey(currentSelection, previousSelection)) {
          dismissedSelectionRef.current = currentSelection;
          setAnchor(null);
          return;
        }
        if (sameSelectionRangeKey(currentSelection, dismissedSelectionRef.current)) {
          return;
        }
        dismissedSelectionRef.current = null;
        setAnchor(readSelectionInStream());
      });
      selectionFrame = { id: frameId, startedInStream: origin === 'inside' };
    };
    const onCopy = () => {
      cancelSelectionFrame();
      dismissedSelectionRef.current = readSelectionRangeKey(window.getSelection());
      setAnchor(null);
    };
    const onSelectionChange = () => {
      const currentSelection = readSelectionRangeKey(window.getSelection());
      if (!sameSelectionRangeKey(currentSelection, selectionAtMouseDown)) {
        selectionAtMouseDown = null;
      }
      if (!currentSelection) {
        dismissedSelectionRef.current = null;
        cancelSelectionFrame();
        if (anchorRef.current) setAnchor(null);
        return;
      }
      if (
        dismissedSelectionRef.current &&
        !sameSelectionRangeKey(currentSelection, dismissedSelectionRef.current)
      ) {
        dismissedSelectionRef.current = null;
      }
      if (!anchorRef.current || selectionFrame?.startedInStream) return;
      cancelSelectionFrame();
      setAnchor(readSelectionInStream());
    };
    const onScrollOrResize = () => {
      if (!anchorRef.current) return;
      const currentSelection = readSelectionRangeKey(window.getSelection());
      const changedSelection = currentSelection &&
        !sameSelectionRangeKey(currentSelection, selectionAtMouseDown) &&
        !sameSelectionRangeKey(currentSelection, dismissedSelectionRef.current);
      if (selectionFrame?.startedInStream && changedSelection) return;
      cancelSelectionFrame();
      if (pointerOriginRef.current !== 'inside' || !changedSelection) {
        dismissedSelectionRef.current = currentSelection;
      }
      setAnchor(null);
    };
    const container = containerRef.current;
    if (container) container.dataset.selectionQuoteContext = '';
    if (dismissOnCopy) container?.addEventListener('copy', onCopy);
    const unsubscribeAddToChat = window.electronAPI.onSelectionContextMenuAddToChat(() => {
      const currentSelection = readSelectionInStream();
      if (currentSelection) commitQuote(currentSelection);
    });
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      cancelSelectionFrame();
      if (dismissOnCopy) container?.removeEventListener('copy', onCopy);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
      unsubscribeAddToChat();
      if (container?.dataset.selectionQuoteContext === '') {
        delete container.dataset.selectionQuoteContext;
      }
    };
  }, [commitQuote, containerRef, dismissOnCopy, getQuoteText]);

  if (!anchor) return null;

  const handleAdd = () => {
    commitQuote(anchor);
  };

  return createPortal(
    <div
      ref={pillRef}
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-float-top flex w-max max-w-[calc(100vw-16px)] flex-wrap justify-center gap-1 rounded-full bg-popover p-1 shadow-[shadow:var(--shadow-menu)]"
      style={{
        left: clamp(anchor.x, pillSize.width / 2 + BUTTON_EDGE_MARGIN_PX, window.innerWidth - pillSize.width / 2 - BUTTON_EDGE_MARGIN_PX),
        top: getMenuTop(anchor, placement, pillSize.height),
        transform: 'translateX(-50%)',
      }}
    >
      <Button variant="secondary" size="sm" compact type="button" onClick={handleAdd}>
        <MessageSquarePlus className="h-3.5 w-3.5" />
        {t('chat.quote.addToChat')}
      </Button>
      {onAskInSideChat && <Button variant="secondary" size="sm" compact type="button" disabled={openingSideChat}
        onClick={async () => {
          setOpeningSideChat(true);
          try {
            if (await onAskInSideChat(anchor.text.slice(0, QUOTE_MAX_CHARS))) {
              clearSelectionInContainer(containerRef.current);
              dismissedSelectionRef.current = null;
              setAnchor(null);
            }
          } finally { setOpeningSideChat(false); }
        }}>
        {t(openingSideChat ? 'chat.sideChat.opening' : 'chat.sideChat.title')}
      </Button>}
      {anchor.selection !== null && (
        <PluginUiSelectionActions sessionId={sessionId} selection={anchor.selection} onDone={dismissSelection} />
      )}
    </div>,
    document.body,
  );
}
