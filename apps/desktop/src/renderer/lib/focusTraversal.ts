function firstDirectSummary(details: HTMLElement): HTMLElement | null {
  for (let child = details.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName === 'SUMMARY') return child as HTMLElement;
  }
  return null;
}

function isFocusableDetailsSummary(element: HTMLElement): boolean {
  if (element.tagName !== 'SUMMARY') return false;
  const parent = element.parentElement;
  if (!parent || parent.tagName !== 'DETAILS') return false;
  if (element.getAttribute('tabindex') === '-1') return false;
  return firstDirectSummary(parent) === element;
}

export function collectTabbables(
  scope: Document | HTMLElement,
  additionalCandidate?: (element: HTMLElement) => boolean,
): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  const walkerRoot = scope instanceof Document ? (scope.documentElement ?? scope.body) : scope;
  if (!walkerRoot) return nodes;
  const doc = scope instanceof Document ? scope : scope.ownerDocument;
  const walker = doc.createTreeWalker(walkerRoot, NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => {
      const element = node as HTMLElement;
      const isHiddenInput = element instanceof HTMLInputElement && element.type === 'hidden';
      if (element.hasAttribute('disabled') || element.hidden || isHiddenInput || element.closest('[inert]')) {
        return NodeFilter.FILTER_SKIP;
      }
      return element.tabIndex >= 0 || isFocusableDetailsSummary(element) || additionalCandidate?.(element)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });
  while (walker.nextNode()) nodes.push(walker.currentNode as HTMLElement);
  const hiddenCache = new Map<Element, boolean>();
  return nodes.filter((element) => !isHiddenForFocus(element, hiddenCache));
}

function isHiddenForFocus(node: HTMLElement, hiddenCache: Map<Element, boolean>): boolean {
  const cached = hiddenCache.get(node);
  if (cached !== undefined) return cached;
  const view = node.ownerDocument.defaultView;
  const path: HTMLElement[] = [];
  let hidden = view?.getComputedStyle(node).visibility === 'hidden';
  let cursor: HTMLElement | null = node;
  while (!hidden && cursor) {
    path.push(cursor);
    const parent: HTMLElement | null = cursor.parentElement;
    if (
      view?.getComputedStyle(cursor).display === 'none' ||
      (parent?.tagName === 'DETAILS' && !parent.hasAttribute('open') && cursor !== firstDirectSummary(parent))
    ) {
      hidden = true;
      break;
    }
    if (parent) {
      const parentCached = hiddenCache.get(parent);
      if (parentCached !== undefined) { hidden = parentCached; break; }
    }
    cursor = parent;
  }
  for (const element of path) hiddenCache.set(element, hidden);
  return hidden;
}

export function handOffTabIntoCard(
  cardRoot: HTMLElement | null,
  event: { shiftKey: boolean },
): boolean {
  if (event.shiftKey || !cardRoot) return false;
  const first = collectTabbables(cardRoot)[0];
  if (!first) return false;
  first.focus();
  return true;
}

export function handOffTabFromCard(
  cardRoot: HTMLElement,
  event: { shiftKey: boolean },
  anchor?: HTMLElement | null,
): boolean {
  const active = cardRoot.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || !cardRoot.contains(active)) return false;

  const inside = collectTabbables(cardRoot);
  if (inside.length === 0) return false;
  const atLastEdge = !event.shiftKey && active === inside[inside.length - 1];
  const atFirstEdge = event.shiftKey && active === inside[0]!;
  if (!atLastEdge && !atFirstEdge) return false;

  if (anchor && anchor.isConnected && !cardRoot.contains(anchor)) {
    const outside = collectTabbables(
      cardRoot.ownerDocument,
      (element) => element === anchor,
    ).filter((element) => !cardRoot.contains(element));
    const anchorIndex = outside.indexOf(anchor);
    if (anchorIndex === -1) return false;
    if (!event.shiftKey) {
      const next = outside[anchorIndex + 1];
      if (!next) return false;
      next.focus();
      return true;
    }
    const previous = anchor.tabIndex >= 0
      ? anchor
      : anchorIndex > 0
        ? outside[anchorIndex - 1]!
        : null;
    if (!previous) return false;
    previous.focus();
    return true;
  }

  const tabbables = collectTabbables(cardRoot.ownerDocument);
  if (tabbables.length === 0) return false;
  const activeIndex = tabbables.indexOf(active);
  if (activeIndex === -1) return false;
  const lastInside = (() => {
    for (let i = tabbables.length - 1; i >= 0; i -= 1) {
      if (cardRoot.contains(tabbables[i]!)) return i;
    }
    return -1;
  })();
  const firstInside = tabbables.findIndex((element) => cardRoot.contains(element));
  if (lastInside === -1 || firstInside === -1) return false;

  if (!event.shiftKey && active === tabbables[lastInside]!) {
    const next = tabbables[lastInside + 1];
    if (!next) return false;
    next.focus();
    return true;
  }
  if (event.shiftKey && active === tabbables[firstInside]!) {
    const previous = firstInside > 0 ? tabbables[firstInside - 1]! : null;
    if (!previous) return false;
    previous.focus();
    return true;
  }
  return false;
}
