import { matchPath } from 'react-router-dom';

import { focusAnnotationPreviewForHosts } from '@/components/chat/messageStreamAnnotationGuard';
import { getSplitPanes, splitGroupStore } from '../splitGroupStore';

export function isSessionRemovalRouteCurrent(sessionId: string): boolean {
  const pathname = window.location.hash.slice(1).split(/[?#]/, 1)[0];
  return [
    '/cc-agent/:sessionId',
    '/cc-agent/files/:sessionId',
    '/cc-agent/orca/:sessionId',
    '/bots/:botId/session/:sessionId',
    '/bots/:botId/history/:sessionId',
  ].some((path) => matchPath(path, pathname)?.params.sessionId === sessionId);
}

export function focusAnnotationPreviewBeforeSessionRemoval(
  sessionIds: readonly string[],
  activeSessionId: string | null | undefined,
): boolean {
  const removed = new Set(sessionIds);
  const panes = getSplitPanes(splitGroupStore.getSnapshot().root);
  const removedPanes = panes.filter((pane) => removed.has(pane.sessionId));
  const leavesActiveRoute = activeSessionId && removed.has(activeSessionId) &&
    isSessionRemovalRouteCurrent(activeSessionId);
  const collapsesSplit = removedPanes.length > 0 && panes.length - removedPanes.length < 2;
  const affectedPanes = leavesActiveRoute || collapsesSplit ? panes : removedPanes;
  return focusAnnotationPreviewForHosts([...removed, ...affectedPanes.map((pane) => pane.key)]);
}

const SESSION_ROW = '[data-sidebar-session-row="true"][data-session-id]';

function visibleSidebarRows(root: Document | Element, selector: string): HTMLElement[] {
  const styleVisibility = new Map<HTMLElement, boolean>();
  const coveringAncestors = findSearchOverlayCoveringAncestors(root);
  return Array.from(root.querySelectorAll<HTMLElement>(selector))
    .filter(node => isRenderedVisible(node, coveringAncestors, styleVisibility));
}

export function getVisibleSidebarSessionIds(root?: Document | Element | null): string[] {
  if (root == null && typeof document === 'undefined') return [];
  const ids = new Set<string>();
  for (const row of visibleSidebarRows(root ?? document, SESSION_ROW).sort(compareSidebarRowOrder)) {
    if (row.dataset.sessionId) ids.add(row.dataset.sessionId);
  }
  return [...ids];
}

type InboxTarget = { sessionId: string };

export function getVisibleInboxTargets(section: Element): Map<string, InboxTarget> {
  const targets = new Map<string, InboxTarget>();
  for (const row of visibleSidebarRows(section, SESSION_ROW)) {
    const { sessionId } = row.dataset;
    if (sessionId) targets.set(`session:${sessionId}`, { sessionId });
  }
  return targets;
}

function compareSidebarRowOrder(a: HTMLElement, b: HTMLElement): number {
  const aOrder = getSidebarRowOrder(a);
  const bOrder = getSidebarRowOrder(b);
  if (aOrder == null && bOrder == null) return 0;
  if (aOrder == null) return 1;
  if (bOrder == null) return -1;
  return aOrder - bOrder;
}

function getSidebarRowOrder(node: HTMLElement): number | null {
  const orderedRow =
    typeof node.closest === 'function'
      ? node.closest<HTMLElement>('[data-sidebar-row-order]')
      : null;
  const raw = orderedRow?.dataset.sidebarRowOrder;
  if (raw == null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function findSearchOverlayCoveringAncestors(queryRoot: Document | Element): Element[] {
  const searchRoot =
    queryRoot instanceof Document ? queryRoot : (queryRoot.ownerDocument ?? queryRoot);
  if (typeof searchRoot.querySelectorAll !== 'function') return [];
  const ancestors: Element[] = [];
  for (const overlay of searchRoot.querySelectorAll('[data-conversation-search-overlay]')) {
    if (!(overlay instanceof HTMLElement)) continue;
    const ancestor = overlay.closest('aside, [data-sidebar], nav');
    if (ancestor) ancestors.push(ancestor);
  }
  return ancestors;
}

function isRenderedVisible(
  node: HTMLElement,
  coveringAncestors: readonly Element[],
  styleVisibility: Map<HTMLElement, boolean>,
): boolean {
  if (isCoveredBySearchOverlay(node, coveringAncestors)) return false;
  if (
    typeof node.closest === 'function' &&
    node.closest('[data-sidebar-section-collapsed="true"]')
  ) {
    return false;
  }
  return hasVisibleStyleChain(node, styleVisibility);
}

function hasVisibleStyleChain(node: HTMLElement, cache: Map<HTMLElement, boolean>): boolean {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
  const visible =
    !node.hasAttribute?.('hidden') &&
    (!style ||
      (style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.visibility !== 'collapse' &&
        (style.opacity === '' || Number(style.opacity) !== 0))) &&
    (!node.parentElement || hasVisibleStyleChain(node.parentElement, cache));
  cache.set(node, visible);
  return visible;
}

function isCoveredBySearchOverlay(
  node: HTMLElement,
  coveringAncestors: readonly Element[],
): boolean {
  if (coveringAncestors.length === 0) return false;
  if (typeof node.closest !== 'function') return false;
  if (node.closest('[data-conversation-search-overlay]')) return false;
  return coveringAncestors.some((ancestor) => ancestor.contains(node));
}

export function pickSessionIdAfterRemoval(
  orderedSessionIds: readonly string[],
  removedSessionIds: ReadonlySet<string>,
  anchorSessionId: string,
): string | null {
  const anchorIndex = orderedSessionIds.indexOf(anchorSessionId);
  if (anchorIndex < 0) return null;

  for (let index = anchorIndex + 1; index < orderedSessionIds.length; index += 1) {
    const sessionId = orderedSessionIds[index];
    if (!removedSessionIds.has(sessionId)) return sessionId;
  }

  for (let index = anchorIndex - 1; index >= 0; index -= 1) {
    const sessionId = orderedSessionIds[index];
    if (!removedSessionIds.has(sessionId)) return sessionId;
  }

  return null;
}
