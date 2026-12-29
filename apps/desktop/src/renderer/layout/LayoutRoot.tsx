import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';

import {
  MIN_SPLIT_CHILD_FRACTION,
  transferSplitFraction,
  transferSplitFractionRelay,
  type Layout,
  type LayoutNode,
  type PaneNode,
} from '../../shared/layoutTree';
import { RIGHT_SIDEBAR_MIN_WIDTH } from '../hooks/useRightSidebarResize';
import { SidebarPresentationContext, useSidebarPresentation } from './sidebarPresentation';
import {
  clearAllRightTabsPreferredWidths,
  readRightTabsPreferredWidth,
  subscribeRightTabsPreferredWidths,
  writeRightTabsPreferredWidth,
  type RightTabsWidthScope,
} from './rightTabsWidthPrefs';
import { installGhostDevTools } from '../cindy-brain/ghostDevTools';
import { ensureGhostPanelsRegistered, useGhostPanelsSync } from '../cindy-brain/ghostPanels';
import type { InstalledGhost } from '../../shared/ghost';
import { registerBuiltinPanels } from '../panels/builtinPanels';
import {
  getPanelKind,
  getPanelRegistryVersion,
  isPanelKindParked,
  subscribePanelRegistry,
  type PanelDefinition,
} from '../panels/registry';
import { installLayoutDevTools } from './layoutDevTools';
import { PanelMaximizeContext, type PanelMaximizeState } from './panelMaximize';
import {
  PaneAtWindowLeftProvider,
  PaneAtWindowTopProvider,
  PaneFillProvider,
} from './panePlacement';
import { PaneWidthProvider, useContentAvailableWidth } from './paneWidths';

const AVAILABLE_WIDTH_FALLBACK = 1200;
const CHAT_MIN_PX = 400;
const ROOT_WIDTH_SELF_HEAL_SETTLE_MS = 120;
const NON_CHAT_FLOOR_PX = 120;
export const RIGHT_TABS_AUTO_COLLAPSE_FLOOR_PX = RIGHT_SIDEBAR_MIN_WIDTH;
const GRID_PANE_MIN_HEIGHT_PX = 120;

function isPanelKindMounted(kind: string): boolean {
  return getPanelKind(kind) !== null;
}

function isPanelKindVisible(kind: string): boolean {
  return isPanelKindMounted(kind) && !isPanelKindParked(kind);
}

function containsChat(node: LayoutNode): boolean {
  if (node.type === 'pane') return node.panelKind === 'chat-main';
  return node.children.some((child) => containsChat(child.node));
}

const PanelHost = memo(function PanelHost({
  node,
  definition,
  visible,
  fill = false,
  atWindowTop = true,
  atWindowLeft = true,
}: {
  node: PaneNode;
  definition: PanelDefinition | null;
  visible: boolean;
  fill?: boolean;
  atWindowTop?: boolean;
  atWindowLeft?: boolean;
}): ReactNode {
  if (!definition || !visible) return null;
  const Component = definition.Component;
  return (
    <PaneAtWindowTopProvider value={atWindowTop}>
      <PaneAtWindowLeftProvider value={atWindowLeft}>
        <PaneFillProvider value={fill}>
          <Component paneId={node.id} />
        </PaneFillProvider>
      </PaneAtWindowLeftProvider>
    </PaneAtWindowTopProvider>
  );
});

interface SplitChildEntry {
  treeIndex: number;
  fraction: number;
  share: number;
  parked: boolean;
  node: LayoutNode;
}

interface ActiveSplitLedger {
  entries: SplitChildEntry[];
  mounted: SplitChildEntry[];
  scale: number;
}

function isLayoutNodeVisible(node: LayoutNode): boolean {
  if (node.type === 'pane') return isPanelKindVisible(node.panelKind);
  return node.children.some((child) => isLayoutNodeVisible(child.node));
}

function isLayoutNodeMounted(node: LayoutNode): boolean {
  if (node.type === 'pane') return isPanelKindMounted(node.panelKind);
  return node.children.some((child) => isLayoutNodeMounted(child.node));
}

function activeSplitLedger(children: { fraction: number; node: LayoutNode }[]): ActiveSplitLedger {
  const mountedChildren = children
    .map((c, treeIndex) => ({ treeIndex, fraction: c.fraction, node: c.node }))
    .filter((e) => isLayoutNodeMounted(e.node));
  const visible = mountedChildren.filter((e) => isLayoutNodeVisible(e.node));
  const scale = visible.reduce((sum, e) => sum + e.fraction, 0);
  const mounted: SplitChildEntry[] = mountedChildren.map((e) =>
    isLayoutNodeVisible(e.node)
      ? {
          ...e,
          share: scale > 0 ? e.fraction / scale : 1 / Math.max(1, visible.length),
          parked: false,
        }
      : { ...e, share: 0, parked: true },
  );
  return { scale, mounted, entries: mounted.filter((e) => !e.parked) };
}

function visibleSplitChildren(
  children: { fraction: number; node: LayoutNode }[],
): SplitChildEntry[] {
  return activeSplitLedger(children).entries;
}

export function effectiveChatMinPx(available: number, nonChatFloorPx = 0): number {
  if (!(available > 0)) return CHAT_MIN_PX;
  return Math.min(CHAT_MIN_PX, Math.max(0, available - Math.max(0, nonChatFloorPx)));
}

function paneMinPx(node: LayoutNode): number {
  if (node.type === 'pane' && node.panelKind === 'chat-main') return CHAT_MIN_PX;
  if (node.type === 'pane') return NON_CHAT_FLOOR_PX;
  const childMins = node.children.map((child) => paneMinPx(child.node));
  return node.direction === 'row'
    ? childMins.reduce((sum, value) => sum + value, 0)
    : Math.max(NON_CHAT_FLOOR_PX, ...childMins);
}

const CHAT_MIN_HEIGHT_PX = 200;
function paneMinHeightPx(node: LayoutNode): number {
  if (node.type === 'pane') return node.panelKind === 'chat-main' ? CHAT_MIN_HEIGHT_PX : GRID_PANE_MIN_HEIGHT_PX;
  const childMins = node.children.map((child) => paneMinHeightPx(child.node));
  return node.direction === 'column'
    ? childMins.reduce((sum, value) => sum + value, 0)
    : Math.max(GRID_PANE_MIN_HEIGHT_PX, ...childMins);
}

export function normalizeSubMinFractions(
  layout: Layout,
  avail: number,
  isRegistered: (kind: string) => boolean,
): Layout | null {
  if (layout.content.type !== 'split' || layout.content.direction !== 'row') return null;
  const children = layout.content.children;
  const chatIndex = children.findIndex((c) => containsChat(c.node));
  if (chatIndex < 0) return null;
  const nodeIsRegistered = (node: LayoutNode): boolean =>
    node.type === 'pane'
      ? isRegistered(node.panelKind)
      : node.children.some((child) => nodeIsRegistered(child.node));
  const scale = children
    .filter((c) => nodeIsRegistered(c.node))
    .reduce((sum, c) => sum + c.fraction, 0);
  if (!(scale > 0)) return null;

  let neededTotal = 0;
  const bumps = new Map<number, number>();
  children.forEach((child, index) => {
    const node = child.node;
    if (containsChat(node)) return;
    if (!nodeIsRegistered(node)) return;
    const minShare = paneMinPx(node) / avail;
    const share = child.fraction / scale;
    if (share >= minShare) return;
    bumps.set(index, minShare);
    neededTotal += minShare - share;
  });
  if (bumps.size === 0) return null;

  const chatAfter = children[chatIndex].fraction / scale - neededTotal;
  if (chatAfter * avail < CHAT_MIN_PX) return null;

  const next = structuredClone(layout);
  const nextChildren = (next.content as { children: { fraction: number }[] }).children;
  for (const [index, target] of bumps) nextChildren[index].fraction = target * scale;
  nextChildren[chatIndex].fraction = chatAfter * scale;
  return next;
}

interface RootWidthState {
  panelWidths: Record<string, string>;
  splitWidths: Record<string, string>;
}

function effectiveRightTabsTarget(
  entries: SplitChildEntry[],
  rightEntry: SplitChildEntry,
  scope: RightTabsWidthScope,
  scopedWidth: number | undefined,
): { share: number; preferredWidth: number | undefined } {
  if (scope === 'default') {
    const paneWidth = rightEntry.node.type === 'pane' ? rightEntry.node.preferredWidth : undefined;
    return { share: rightEntry.share, preferredWidth: paneWidth };
  }
  if (scopedWidth !== undefined) {
    return { share: rightEntry.share, preferredWidth: scopedWidth };
  }
  const chatEntry = entries.find((entry) => containsChat(entry.node));
  const fallbackShare = chatEntry ? (chatEntry.share + rightEntry.share) / 2 : rightEntry.share;
  return { share: fallbackShare, preferredWidth: undefined };
}

function rootEntryHorizontalSignatureMatch(
  prevEntry: SplitChildEntry | undefined,
  nextEntry: SplitChildEntry,
): boolean {
  if (!prevEntry) return false;
  if (Math.abs(prevEntry.share - nextEntry.share) > 1e-6) return false;
  const prevPreferred = prevEntry.node.type === 'pane' ? prevEntry.node.preferredWidth : undefined;
  const nextPreferred = nextEntry.node.type === 'pane' ? nextEntry.node.preferredWidth : undefined;
  return prevPreferred === nextPreferred;
}

function computeRootWidths(
  layout: Layout,
  live: Record<string, number> | null,
  anchoredWidth?: number,
  rightTabsWidthScope: RightTabsWidthScope = 'default',
  scopedRightTabsWidth?: number,
  anchoredOtherPanePixels?: Record<string, number>,
): RootWidthState {
  const panelWidths: Record<string, string> = {};
  const splitWidths: Record<string, string> = {};
  if (layout.content.type !== 'split' || layout.content.direction !== 'row') {
    return { panelWidths, splitWidths };
  }
  const entries = visibleSplitChildren(layout.content.children);
  for (const entry of entries) {
    const node = entry.node;
    if (containsChat(node)) continue;
    const liveShare = live?.[node.id];
    const isLive = liveShare !== undefined;
    const isRightTabs = node.type === 'pane' && node.panelKind === 'right-tabs';
    const rightTarget = !isLive && isRightTabs
      ? effectiveRightTabsTarget(entries, entry, rightTabsWidthScope, scopedRightTabsWidth)
      : null;
    const share = liveShare ?? rightTarget?.share ?? entry.share;
    const min = paneMinPx(node);
    const savedPixels = !isLive && node.type === 'pane'
      ? (rightTarget ? rightTarget.preferredWidth : node.preferredWidth)
      : undefined;
    const preservedPixels = !isLive && !isRightTabs ? anchoredOtherPanePixels?.[node.id] : undefined;
    const anchoredPixels = isLive || anchoredWidth === undefined ? null :
      Math.max(min, Math.min(savedPixels ?? preservedPixels ?? share * anchoredWidth, anchoredWidth - CHAT_MIN_PX));
    const preferred = anchoredPixels === null
      ? savedPixels === undefined ? `${share * 100}cqw` : `${savedPixels}px`
      : isRightTabs
        ? `max(${anchoredPixels}px, calc(100cqw - ${anchoredWidth! - anchoredPixels}px))`
        : `${anchoredPixels}px`;
    const width = `clamp(${min}px, ${preferred}, calc(100cqw - ${CHAT_MIN_PX}px))`;
    if (node.type === 'pane') panelWidths[node.panelKind] = width;
    else splitWidths[node.id] = width;
  }
  return { panelWidths, splitWidths };
}

function StaticDivider({ direction, id }: { direction: 'row' | 'column'; id: string }): ReactNode {
  return (
    <div
      aria-hidden
      data-testid="layout-divider"
      key={`divider-${id}`}
      className={direction === 'row' ? 'layout-divider-v' : 'layout-divider-h'}
    />
  );
}

function containsPanelKind(node: LayoutNode, kind: string): boolean {
  if (node.type === 'pane') return node.panelKind === kind;
  return node.children.some((child) => containsPanelKind(child.node, kind));
}

function isNodeCollapsedByRightTabs(node: LayoutNode, rightTabsCollapsed: boolean): boolean {
  if (!rightTabsCollapsed) return false;
  if (node.type === 'pane') return node.panelKind === 'right-tabs';
  const visibleChildren = activeSplitLedger(node.children).entries;
  return (
    visibleChildren.length > 0 &&
    visibleChildren.every((child) => isNodeCollapsedByRightTabs(child.node, true))
  );
}

interface NodeViewProps {
  node: LayoutNode;
  fillPane?: boolean;
  atWindowTop?: boolean;
  atWindowLeft?: boolean;
  liveFractions: Record<string, number> | null;
  maximizedKind: string | null;
  chatOnly?: boolean;
  rightTabsCollapsed?: boolean;
  onLive: (live: Record<string, number> | null) => void;
  onCommitted: (layout: Layout) => void;
}

function NodeView({
  node,
  fillPane = false,
  atWindowTop = true,
  atWindowLeft = true,
  liveFractions,
  maximizedKind,
  chatOnly = false,
  rightTabsCollapsed = false,
  onLive,
  onCommitted,
}: NodeViewProps): ReactNode {
  const splitRef = useRef<HTMLDivElement>(null);
  if (node.type === 'pane') {
    return (
      <PanelHost
        node={node}
        definition={getPanelKind(node.panelKind)}
        visible={isPanelKindMounted(node.panelKind)}
        fill={fillPane}
        atWindowTop={atWindowTop}
        atWindowLeft={atWindowLeft}
      />
    );
  }
  const ledger = activeSplitLedger(node.children);
  const rendered = chatOnly
    ? ledger.entries.filter((entry) => containsChat(entry.node))
    : ledger.mounted;
  const visibleEntries = rendered.filter((entry) => !entry.parked);
  const activeEntries = visibleEntries.filter(
    (entry) => !isNodeCollapsedByRightTabs(entry.node, rightTabsCollapsed),
  );
  const collapsedAnyRightTabs = activeEntries.length < visibleEntries.length;
  const activeScale = activeEntries.reduce((sum, entry) => sum + entry.fraction, 0);
  const firstActiveIndex = visibleEntries.findIndex(
    (entry) => !isNodeCollapsedByRightTabs(entry.node, rightTabsCollapsed),
  );
  const items: ReactNode[] = [];
  let previous: SplitChildEntry | null = null;
  let activeIndex = -1;
  rendered.forEach((entry) => {
    if (!entry.parked) activeIndex += 1;
    const i = entry.parked ? -1 : activeIndex;
    const entryHasMaximized =
      maximizedKind !== null && containsPanelKind(entry.node, maximizedKind);
    const collapsedRightTabs = isNodeCollapsedByRightTabs(entry.node, rightTabsCollapsed);
    const hiddenFromFlow = entry.parked || collapsedRightTabs;
    const activeShare = !hiddenFromFlow
      ? activeScale > 0
        ? entry.fraction / activeScale
        : 1 / Math.max(1, activeEntries.length)
      : 0;
    const activeEntry: SplitChildEntry = hiddenFromFlow ? entry : { ...entry, share: activeShare };
    if (previous !== null && !hiddenFromFlow && maximizedKind === null) {
      items.push(
        node.direction === 'column' ? (
          <ColumnDivider
            key={`divider-${entry.node.id}`}
            splitId={node.id}
            top={previous}
            bottom={activeEntry}
            containerRef={splitRef}
            shareScale={activeScale}
            onLive={onLive}
            onCommitted={onCommitted}
          />
        ) : (
          <StaticDivider
            key={`divider-${entry.node.id}`}
            direction={node.direction}
            id={entry.node.id}
          />
        ),
      );
    }
    const share = liveFractions?.[entry.node.id] ?? activeShare;
    const hiddenByMaximize = maximizedKind !== null && !entryHasMaximized;
    const collapsed = hiddenByMaximize || hiddenFromFlow;
    const childAtWindowTop =
      atWindowTop &&
      !collapsed &&
      (node.direction === 'row' ||
        (maximizedKind !== null ? entryHasMaximized : i === firstActiveIndex));
    const childAtWindowLeft =
      atWindowLeft &&
      !collapsed &&
      (node.direction === 'column' ||
        (maximizedKind !== null ? entryHasMaximized : i === firstActiveIndex));
    const fillsColumn =
      !hiddenFromFlow &&
      (entryHasMaximized ||
        (activeEntries.length === 1 && (chatOnly || collapsedAnyRightTabs)));
    items.push(
      <div
        key={entry.node.id}
        data-layout-node-id={entry.node.id}
        aria-hidden={collapsed || undefined}
        inert={collapsed || undefined}
        className={`flex min-h-0 min-w-0 overflow-hidden ${
          node.direction === 'column' ? 'w-full flex-col' : 'h-full flex-row'
        } ${fillsColumn ? 'flex-1' : 'flex-none'}`}
        style={
          collapsed
            ? node.direction === 'column'
              ? { height: 0 }
              : { width: 0 }
            : fillsColumn
              ? undefined
              : { flexBasis: `${share * 100}%` }
        }
      >
        <NodeView
          node={entry.node}
          fillPane
          atWindowTop={childAtWindowTop}
          atWindowLeft={childAtWindowLeft}
          liveFractions={liveFractions}
          maximizedKind={maximizedKind}
          chatOnly={chatOnly}
          rightTabsCollapsed={rightTabsCollapsed}
          onLive={onLive}
          onCommitted={onCommitted}
        />
      </div>,
    );
    if (!hiddenFromFlow) previous = activeEntry;
  });
  return (
    <div
      ref={splitRef}
      data-layout-node-id={node.id}
      className={`flex min-h-0 min-w-0 flex-1 ${node.direction === 'row' ? 'flex-row' : 'flex-col'}`}
    >
      {items}
    </div>
  );
}

interface RootDividerPropsExtra {
  shareScale: number;
}

interface RootDividerProps extends RootDividerPropsExtra {
  layout: Layout;
  splitId: string;
  left: SplitChildEntry;
  right: SplitChildEntry;
  visibleSiblings: SplitChildEntry[];
  availableWidthHint: number | null;
  availableWidthRootRef: RefObject<HTMLDivElement | null>;
  onLive: (live: Record<string, number> | null) => void;
  onCommitted: (layout: Layout) => void;
  preserveChatWidth?: boolean;
  nonChatFloorPx?: number;
  rightTabsCollapsed?: boolean;
  rightTabsWidthScope?: RightTabsWidthScope;
  scopedRightTabsWidth?: number;
  onScopedWidthCommitted?: () => void;
}

interface RelayPlan {
  sources: number[];
  receiver: number;
}


function measuredPanePx(node: LayoutNode): number | null {
  const width = rawPanePx(node);
  return width !== null && width > 0 ? width : null;
}

function shareRoomAboveFloor(entry: SplitChildEntry): number {
  return Math.max(0, entry.share - MIN_SPLIT_CHILD_FRACTION);
}

function rawPanePx(node: LayoutNode): number | null {
  const selector =
    node.type === 'pane'
      ? `[data-panel-drag-root="${node.panelKind}"]`
      : `[data-layout-node-id="${node.id}"]`;
  const el = document.querySelector(selector);
  if (!el) return null;
  const width = el.getBoundingClientRect().width;
  return typeof width === 'number' && width >= 0 ? width : null;
}

function alignExpandedPaneFractions(layout: Layout, available: number): Layout | null {
  if (layout.content.type !== 'split' || layout.content.direction !== 'row' || available <= 0) return null;
  const ledger = activeSplitLedger(layout.content.children);
  const chat = ledger.entries.find((entry) => containsChat(entry.node));
  if (!chat) return null;
  const widths = ledger.entries.filter((entry) => entry !== chat).map((entry) => ({
    entry, width: measuredPanePx(entry.node),
  }));
  if (widths.some(({ width }) => width === null)) return null;
  const next = structuredClone(layout);
  if (next.content.type !== 'split') return null;
  const floor = MIN_SPLIT_CHILD_FRACTION * ledger.scale;
  let used = 0;
  for (const { entry, width } of widths) {
    const fraction = Math.max(floor, width! / available * ledger.scale);
    next.content.children[entry.treeIndex].fraction = fraction;
    used += fraction;
  }
  const remaining = ledger.scale - used;
  if (remaining < floor) return null;
  next.content.children[chat.treeIndex].fraction = remaining;
  return next;
}

function alignScopedRightTabsLayout(
  layout: Layout,
  available: number,
  scope: RightTabsWidthScope,
  scopedWidth: number | undefined,
): Layout | null {
  if (
    scope === 'default' ||
    layout.content.type !== 'split' ||
    layout.content.direction !== 'row' ||
    available <= 0
  ) {
    return null;
  }
  const ledger = activeSplitLedger(layout.content.children);
  const chat = ledger.entries.find((entry) => containsChat(entry.node));
  const rightTabs = ledger.entries.find(
    (entry) => entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs',
  );
  if (!chat || !rightTabs) return null;
  const target = effectiveRightTabsTarget(ledger.entries, rightTabs, scope, scopedWidth);
  const targetShare = target.preferredWidth !== undefined
    ? Math.max(NON_CHAT_FLOOR_PX, Math.min(target.preferredWidth, available - CHAT_MIN_PX)) / available
    : target.share;
  const pairFraction = chat.fraction + rightTabs.fraction;
  const desiredRightFraction = Math.max(
    MIN_SPLIT_CHILD_FRACTION,
    Math.min(targetShare * ledger.scale, pairFraction - MIN_SPLIT_CHILD_FRACTION),
  );
  const desiredChatFraction = pairFraction - desiredRightFraction;
  if (desiredChatFraction < MIN_SPLIT_CHILD_FRACTION) return null;
  const next = structuredClone(layout);
  if (next.content.type !== 'split') return null;
  next.content.children[rightTabs.treeIndex].fraction = desiredRightFraction;
  next.content.children[chat.treeIndex].fraction = desiredChatFraction;
  return next;
}

function preserveDefaultRightTabsFraction(
  opLayout: Layout,
  persistedLayout: Layout,
  rightTabsRelaySource: boolean,
): void {
  if (
    rightTabsRelaySource ||
    opLayout.content.type !== 'split' ||
    opLayout.content.direction !== 'row' ||
    persistedLayout.content.type !== 'split' ||
    persistedLayout.content.direction !== 'row'
  ) {
    return;
  }
  const opChildren = opLayout.content.children;
  const persistedChildren = persistedLayout.content.children;
  const opRightIdx = opChildren.findIndex(
    (child) => child.node.type === 'pane' && child.node.panelKind === 'right-tabs',
  );
  const persistedRight = persistedChildren.find(
    (child) => child.node.type === 'pane' && child.node.panelKind === 'right-tabs',
  );
  const opChatIdx = opChildren.findIndex((child) => containsChat(child.node));
  if (opRightIdx < 0 || !persistedRight || opChatIdx < 0) return;
  const pairBudget = opChildren[opRightIdx].fraction + opChildren[opChatIdx].fraction;
  const visibleLedger = activeSplitLedger(opChildren);
  const hasHiddenShare = visibleLedger.entries.length < opChildren.length;
  const floor = hasHiddenShare
    ? MIN_SPLIT_CHILD_FRACTION * visibleLedger.scale
    : MIN_SPLIT_CHILD_FRACTION;
  const roundingTolerance = hasHiddenShare ? 1e-9 : 0;
  const targetRight = Math.max(
    floor,
    Math.min(persistedRight.fraction, pairBudget - floor),
  );
  const targetChat = pairBudget - targetRight;
  if (targetChat < floor - roundingTolerance) return;
  opChildren[opRightIdx].fraction = targetRight;
  opChildren[opChatIdx].fraction = targetChat;
  if (opChildren[opRightIdx].node.type === 'pane' && persistedRight.node.type === 'pane') {
    if (persistedRight.node.preferredWidth === undefined) {
      delete opChildren[opRightIdx].node.preferredWidth;
    } else {
      opChildren[opRightIdx].node.preferredWidth = persistedRight.node.preferredWidth;
    }
  }
}

function RootDivider({
  layout,
  splitId,
  left,
  right,
  visibleSiblings,
  availableWidthHint,
  availableWidthRootRef,
  shareScale,
  onLive,
  onCommitted,
  preserveChatWidth = false,
  nonChatFloorPx = 0,
  rightTabsCollapsed = false,
  rightTabsWidthScope = 'default',
  scopedRightTabsWidth,
  onScopedWidthCommitted,
}: RootDividerProps): ReactNode {
  const [hover, setHover] = useState(false);
  const draggingRef = useRef(false);
  const activeDragCancelRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    activeDragCancelRef.current?.();
  }, []);

  const commit = (amountToLeft: number, relay: RelayPlan | null, baseLayout?: Layout) => {
    const treeAmount = amountToLeft * shareScale;
    if (treeAmount === 0) return;
    const minFraction = MIN_SPLIT_CHILD_FRACTION * shareScale;
    const compressingChat =
      relay !== null && (relay.receiver === right.treeIndex ? treeAmount < 0 : treeAmount > 0);
    try {
      const persistedLayout = window.electronAPI.layout.getStateSync().layout;
      const current = baseLayout ?? persistedLayout;
      const op = compressingChat
        ? transferSplitFractionRelay(
            current,
            splitId,
            relay!.sources,
            relay!.receiver,
            Math.abs(treeAmount),
            minFraction,
          )
        : treeAmount > 0
          ? transferSplitFraction(current, splitId, right.treeIndex, left.treeIndex, treeAmount, minFraction)
          : transferSplitFraction(current, splitId, left.treeIndex, right.treeIndex, -treeAmount, minFraction);
      if (!op.applied) return;
      const involvesRightTabs = [left, right].some(
        (entry) => entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs',
      );
      if (op.layout.content.type === 'split' && op.layout.content.direction === 'row') {
        if (involvesRightTabs) {
          const available = availableWidthRootRef.current?.getBoundingClientRect().width || availableWidthHint || 0;
          const entry = activeSplitLedger(op.layout.content.children).entries.find(
            (item) => item.node.type === 'pane' && item.node.panelKind === 'right-tabs');
          if (entry?.node.type === 'pane' && available > 0) {
            const chatMin = effectiveChatMinPx(available, nonChatFloorPx);
            const nextWidth = Math.round(Math.max(NON_CHAT_FLOOR_PX,
              Math.min(entry.share * available, available - chatMin, 16000)));
            if (rightTabsWidthScope === 'default') {
              entry.node.preferredWidth = nextWidth;
            } else {
              writeRightTabsPreferredWidth(rightTabsWidthScope, nextWidth);
              const isChatRightTabsOnly =
                [left, right].every(
                  (item) =>
                    containsChat(item.node) ||
                    (item.node.type === 'pane' && item.node.panelKind === 'right-tabs'),
                ) &&
                (!compressingChat ||
                  !relay ||
                  relay.sources.every((index) => {
                    const child =
                      current.content.type === 'split' ? current.content.children[index] : undefined;
                    return child ? containsChat(child.node) : false;
                  }));
              if (isChatRightTabsOnly) {
                onScopedWidthCommitted?.();
                return;
              }
              preserveDefaultRightTabsFraction(op.layout, persistedLayout, false);
            }
          }
        } else if (rightTabsWidthScope !== 'default') {
          const rightTabsIndex =
            current.content.type === 'split'
              ? current.content.children.findIndex(
                  (child) => child.node.type === 'pane' && child.node.panelKind === 'right-tabs',
                )
              : -1;
          const rightTabsRelaySource =
            compressingChat && relay !== null && rightTabsIndex >= 0 && relay.sources.includes(rightTabsIndex);
          if (!rightTabsCollapsed && (scopedRightTabsWidth === undefined || rightTabsRelaySource)) {
            const available = availableWidthRootRef.current?.getBoundingClientRect().width || availableWidthHint || 0;
            const entry = activeSplitLedger(op.layout.content.children).entries.find(
              (item) => item.node.type === 'pane' && item.node.panelKind === 'right-tabs',
            );
            if (entry?.node.type === 'pane' && available > 0) {
              const chatMin = effectiveChatMinPx(available, nonChatFloorPx);
              const baseWidth = !rightTabsRelaySource
                ? (measuredPanePx(entry.node) ?? entry.share * available)
                : entry.share * available;
              const retainedWidth = Math.round(
                Math.max(NON_CHAT_FLOOR_PX, Math.min(baseWidth, available - chatMin, 16000)),
              );
              writeRightTabsPreferredWidth(rightTabsWidthScope, retainedWidth);
            }
          }
          preserveDefaultRightTabsFraction(op.layout, persistedLayout, rightTabsRelaySource);
        }
      }
      onCommitted(op.layout);
      void window.electronAPI.layout.set(op.layout).catch(() => undefined);
    } catch {
    }
  };

  const sideRoomShare = (
    entry: SplitChildEntry,
    available: number,
    fallbackPx: number | null,
  ): number => {
    if (!(available > 0)) return 0;
    const minPx = containsChat(entry.node)
      ? effectiveChatMinPx(available, nonChatFloorPx)
      : paneMinPx(entry.node);
    const ledgerPx = entry.share * available;
    const measured = measuredPanePx(entry.node);
    const basisPx = measured ?? Math.min(ledgerPx, fallbackPx ?? ledgerPx);
    const pxRoom = basisPx - minPx;
    const floorRoom = shareRoomAboveFloor(entry);
    return Math.max(0, Math.min(pxRoom / available, floorRoom));
  };

  const chatShrinkPlan = (
    chatEntry: SplitChildEntry,
    otherSide: SplitChildEntry,
    available: number,
    siblings: SplitChildEntry[] = visibleSiblings,
  ): { room: number; relay: RelayPlan } | null => {
    if (!(available > 0)) return null;
    const chatMin = effectiveChatMinPx(available, nonChatFloorPx);
    const measured = rawPanePx(chatEntry.node);
    if (measured === null || measured <= 0) return null;
    const floorRoom = (entry: SplitChildEntry): number => shareRoomAboveFloor(entry);
    let sourcesRoom = floorRoom(chatEntry);
    const idleSources: number[] = [];
    for (const sibling of siblings) {
      if (sibling === chatEntry || sibling === otherSide) continue;
      const width = rawPanePx(sibling.node);
      if (width !== null && width < 1) {
        sourcesRoom += floorRoom(sibling);
        idleSources.push(sibling.treeIndex);
      }
    }
    const pxRoom = Math.max(0, measured - chatMin) / available;
    return {
      room: Math.min(pxRoom, sourcesRoom),
      relay: { sources: [chatEntry.treeIndex, ...idleSources], receiver: otherSide.treeIndex },
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || draggingRef.current) return;
    e.preventDefault();
    draggingRef.current = true;
    const startX = e.clientX;
    const measuredAvailable = availableWidthRootRef.current?.getBoundingClientRect().width ?? 0;
    const available =
      availableWidthHint && availableWidthHint > 0
        ? availableWidthHint
        : measuredAvailable > 0
          ? measuredAvailable
          : AVAILABLE_WIDTH_FALLBACK;
    const alignedLayout = (preserveChatWidth ? alignExpandedPaneFractions(layout, available) : null)
      ?? alignScopedRightTabsLayout(layout, available, rightTabsWidthScope, scopedRightTabsWidth)
      ?? normalizeSubMinFractions(layout, available, isPanelKindVisible);
    const alignedLedger =
      alignedLayout?.content.type === 'split' && alignedLayout.content.direction === 'row'
        ? activeSplitLedger(alignedLayout.content.children)
        : null;
    const alignedLeft = alignedLedger?.entries.find((entry) => entry.treeIndex === left.treeIndex);
    const alignedRight = alignedLedger?.entries.find((entry) => entry.treeIndex === right.treeIndex);
    const dragBaseLayout = alignedLeft && alignedRight ? alignedLayout : undefined;
    const startL = alignedLeft?.share ?? left.share;
    const startR = alignedRight?.share ?? right.share;
    const dragLeft = alignedLeft && alignedRight ? alignedLeft : left;
    const dragRight = alignedLeft && alignedRight ? alignedRight : right;
    const dragSiblings = alignedLeft && alignedRight && alignedLedger ? alignedLedger.entries : visibleSiblings;
    const chatEntry = containsChat(dragLeft.node) ? dragLeft : containsChat(dragRight.node) ? dragRight : null;
    const shrinkPlan = chatEntry
      ? chatShrinkPlan(chatEntry, chatEntry === dragLeft ? dragRight : dragLeft, available, dragSiblings)
      : null;
    let dMin = -sideRoomShare(dragLeft, available, null);
    let dMax = sideRoomShare(dragRight, available, null);
    if (shrinkPlan && chatEntry === dragLeft) dMin = -shrinkPlan.room;
    if (shrinkPlan && chatEntry === dragRight) dMax = shrinkPlan.room;
    const relay: RelayPlan | null = shrinkPlan?.relay ?? null;
    let lastD = 0;

    document.body.classList.add('resizing-pane');
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.documentElement.style.cursor;
    document.body.style.userSelect = 'none';
    document.documentElement.style.cursor = 'col-resize';

    let liveRafId: number | null = null;
    let queuedLive: Record<string, number> | null = null;
    const scheduleLive = (next: Record<string, number>) => {
      if (liveRafId === null) {
        onLive(next);
        liveRafId = window.requestAnimationFrame(() => {
          liveRafId = null;
          if (queuedLive !== null) {
            const latest = queuedLive;
            queuedLive = null;
            onLive(latest);
          }
        });
      } else {
        queuedLive = next;
      }
    };

    const onMove = (me: PointerEvent) => {
      if (typeof me.buttons === 'number' && me.buttons === 0) {
        finish(false);
        return;
      }
      const d = Math.min(dMax, Math.max(dMin, (me.clientX - startX) / available));
      lastD = d;
      scheduleLive({
        ...(preserveChatWidth && alignedLedger ? Object.fromEntries(
          alignedLedger.entries.map((entry) => [entry.node.id, entry.share]),
        ) : {}),
        [left.node.id]: startL + d, [right.node.id]: startR - d,
      });
    };
    const finish = (commitIt: boolean) => {
      activeDragCancelRef.current = null;
      if (liveRafId !== null) {
        window.cancelAnimationFrame(liveRafId);
        liveRafId = null;
      }
      queuedLive = null;
      draggingRef.current = false;
      document.body.classList.remove('resizing-pane');
      document.body.style.userSelect = prevUserSelect;
      document.documentElement.style.cursor = prevCursor;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('blur', onCancel);
      if (commitIt && lastD !== 0) commit(lastD, relay, dragBaseLayout ?? undefined);
      onLive(null);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onHidden = () => {
      if (document.visibilityState === 'hidden') finish(false);
    };
    activeDragCancelRef.current = onCancel;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('blur', onCancel);
  };

  const onDoubleClick = () => {
    const measuredAvailable = availableWidthRootRef.current?.getBoundingClientRect().width ?? 0;
    const available =
      availableWidthHint && availableWidthHint > 0
        ? availableWidthHint
        : measuredAvailable > 0
          ? measuredAvailable
          : AVAILABLE_WIDTH_FALLBACK;
    const aligned =
      (preserveChatWidth ? alignExpandedPaneFractions(layout, available) : null) ??
      alignScopedRightTabsLayout(layout, available, rightTabsWidthScope, scopedRightTabsWidth);
    const alignedEntries = aligned?.content.type === 'split'
      ? activeSplitLedger(aligned.content.children).entries : [];
    const alignedLeft = alignedEntries.find((entry) => entry.treeIndex === left.treeIndex) ?? left;
    const alignedRight = alignedEntries.find((entry) => entry.treeIndex === right.treeIndex) ?? right;
    const dragSiblings = alignedEntries.length > 0 ? alignedEntries : visibleSiblings;
    const chatEntry = containsChat(alignedLeft.node) ? alignedLeft : containsChat(alignedRight.node) ? alignedRight : null;
    const plan = chatEntry
      ? chatShrinkPlan(chatEntry, chatEntry === alignedLeft ? alignedRight : alignedLeft, available, dragSiblings)
      : null;
    const leftShare = alignedLeft.share;
    const rightShare = alignedRight.share;
    let d = (leftShare + rightShare) / 2 - leftShare;
    if (plan) {
      const compressingChat = chatEntry === alignedLeft ? d < 0 : d > 0;
      if (compressingChat) {
        d = chatEntry === alignedLeft ? Math.max(d, -plan.room) : Math.min(d, plan.room);
      }
    }
    commit(d, plan?.relay ?? null, aligned ?? undefined);
  };

  return (
    <div
      aria-hidden
      data-testid="layout-divider"
      className="layout-divider-v relative"
      style={hover ? { background: 'hsl(var(--sidebar-action-icon))' } : undefined}
    >
      <div
        className="absolute inset-y-0 left-[-3px] z-raised w-[7px] cursor-col-resize"
        style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
      />
    </div>
  );
}

interface ColumnDividerProps {
  splitId: string;
  top: SplitChildEntry;
  bottom: SplitChildEntry;
  containerRef: React.RefObject<HTMLDivElement | null>;
  shareScale: number;
  onLive: (live: Record<string, number> | null) => void;
  onCommitted: (layout: Layout) => void;
}

function ColumnDivider({
  splitId,
  top,
  bottom,
  containerRef,
  shareScale,
  onLive,
  onCommitted,
}: ColumnDividerProps): ReactNode {
  const [hover, setHover] = useState(false);
  const draggingRef = useRef(false);
  const activeDragCancelRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    activeDragCancelRef.current?.();
  }, []);

  const commit = (amountToTop: number) => {
    const treeAmount = amountToTop * shareScale;
    if (treeAmount === 0) return;
    const minFraction = MIN_SPLIT_CHILD_FRACTION * shareScale;
    try {
      const current = window.electronAPI.layout.getStateSync().layout;
      const op =
        treeAmount > 0
          ? transferSplitFraction(current, splitId, bottom.treeIndex, top.treeIndex, treeAmount, minFraction)
          : transferSplitFraction(current, splitId, top.treeIndex, bottom.treeIndex, -treeAmount, minFraction);
      if (!op.applied) return;
      onCommitted(op.layout);
      void window.electronAPI.layout.set(op.layout).catch(() => undefined);
    } catch {
    }
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0 || draggingRef.current) return;
    const available = containerRef.current?.getBoundingClientRect().height ?? 0;
    if (!(available > 0)) return;
    event.preventDefault();
    draggingRef.current = true;
    const startY = event.clientY;
    const startTop = top.share;
    const startBottom = bottom.share;
    const topRoom = Math.max(
      0,
      Math.min(
        startTop - paneMinHeightPx(top.node) / available,
        shareRoomAboveFloor(top),
      ),
    );
    const bottomRoom = Math.max(
      0,
      Math.min(
        startBottom - paneMinHeightPx(bottom.node) / available,
        shareRoomAboveFloor(bottom),
      ),
    );
    let lastDelta = 0;

    document.body.classList.add('resizing-pane');
    const previousUserSelect = document.body.style.userSelect;
    const previousCursor = document.documentElement.style.cursor;
    document.body.style.userSelect = 'none';
    document.documentElement.style.cursor = 'row-resize';

    let liveRafId: number | null = null;
    let queuedLive: Record<string, number> | null = null;
    const scheduleLive = (next: Record<string, number>) => {
      if (liveRafId === null) {
        onLive(next);
        liveRafId = window.requestAnimationFrame(() => {
          liveRafId = null;
          if (queuedLive !== null) {
            const latest = queuedLive;
            queuedLive = null;
            onLive(latest);
          }
        });
      } else {
        queuedLive = next;
      }
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (typeof moveEvent.buttons === 'number' && moveEvent.buttons === 0) {
        finish(false);
        return;
      }
      const delta = Math.min(
        bottomRoom,
        Math.max(-topRoom, (moveEvent.clientY - startY) / available),
      );
      lastDelta = delta;
      scheduleLive({ [top.node.id]: startTop + delta, [bottom.node.id]: startBottom - delta });
    };
    const finish = (commitChange: boolean) => {
      activeDragCancelRef.current = null;
      if (liveRafId !== null) {
        window.cancelAnimationFrame(liveRafId);
        liveRafId = null;
      }
      queuedLive = null;
      draggingRef.current = false;
      document.body.classList.remove('resizing-pane');
      document.body.style.userSelect = previousUserSelect;
      document.documentElement.style.cursor = previousCursor;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('blur', onCancel);
      if (commitChange && lastDelta !== 0) commit(lastDelta);
      onLive(null);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onHidden = () => {
      if (document.visibilityState === 'hidden') finish(false);
    };
    activeDragCancelRef.current = onCancel;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('blur', onCancel);
  };

  const onDoubleClick = () => {
    const total = top.share + bottom.share;
    commit(total / 2 - top.share);
  };

  return (
    <div
      aria-hidden
      data-testid="layout-divider"
      className="layout-divider-h relative"
      style={hover ? { background: 'hsl(var(--sidebar-action-icon))' } : undefined}
    >
      <div
        className="absolute inset-x-0 top-[-3px] z-raised h-[7px] cursor-row-resize"
        style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
      />
    </div>
  );
}

interface LayoutRootProps {
  onInstalledGhostsChange?: (ghosts: InstalledGhost[]) => void;
  suppressNonChatPanels?: boolean;
  rightTabsCollapsed?: boolean;
  rightTabsMaximized?: boolean;
  rightTabsWidthScope?: RightTabsWidthScope;
  sidebarExpansionReady?: boolean;
  onRightTabsAutoCollapse?: () => void;
}

export function LayoutRoot({
  onInstalledGhostsChange,
  suppressNonChatPanels = false,
  rightTabsCollapsed = false,
  rightTabsMaximized = false,
  rightTabsWidthScope = 'default',
  sidebarExpansionReady = true,
  onRightTabsAutoCollapse,
}: LayoutRootProps = {}): ReactNode {
  registerBuiltinPanels();
  ensureGhostPanelsRegistered();
  installLayoutDevTools();
  installGhostDevTools();

  useGhostPanelsSync(onInstalledGhostsChange);
  const ghostSyncVersion = useSyncExternalStore(subscribePanelRegistry, getPanelRegistryVersion);
  const scopedRightTabsWidth = useSyncExternalStore(
    subscribeRightTabsPreferredWidths,
    () => readRightTabsPreferredWidth(rightTabsWidthScope),
  );

  const [layout, setLayout] = useState<Layout>(
    () => window.electronAPI.layout.getStateSync().layout,
  );
  const [scopedAnchorRevision, setScopedAnchorRevision] = useState(0);
  const bumpScopedAnchor = useCallback(() => {
    setScopedAnchorRevision((value) => value + 1);
  }, []);
  const scopedOtherPaneGeometryRef = useRef<
    Partial<
      Record<
        Exclude<RightTabsWidthScope, 'default'>,
        Record<
          string,
          {
            pixels: number;
            anchorWidth: number;
            share: number;
            preferredWidth: number | undefined;
          }
        >
      >
    >
  >({});
  const prevScopedWidthByScopeRef = useRef<
    Partial<Record<Exclude<RightTabsWidthScope, 'default'>, number | undefined>>
  >({});
  const lastResetLayoutRef = useRef<Layout | null>(null);
  useEffect(
    () =>
      window.electronAPI.layout.onChanged(({ layout: next, tabGroupResetToken }) => {
        if (tabGroupResetToken) {
          lastResetLayoutRef.current = next;
          scopedOtherPaneGeometryRef.current = {};
          clearAllRightTabsPreferredWidths();
        }
        setLayout(next);
      }),
    [],
  );
  const layoutRootRef = useRef<HTMLDivElement>(null);

  const expansionEntries = layout.content.type === 'split' && layout.content.direction === 'row'
    ? activeSplitLedger(layout.content.children).entries : [];
  const activeNonChatEntries = suppressNonChatPanels
    ? []
    : expansionEntries.filter(
        (entry) =>
          !containsChat(entry.node) &&
          !(rightTabsCollapsed && entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs'),
      );
  const activeNonChatFloorPx = activeNonChatEntries.reduce(
    (sum, entry) => sum + paneMinPx(entry.node) + 1,
    0,
  );
  const lastExpansionEntry = expansionEntries.at(-1);
  const expandsRight = lastExpansionEntry?.node.type === 'pane' &&
    lastExpansionEntry.node.panelKind === 'right-tabs';
  const sidebarPresentation = useSidebarPresentation(
    layoutRootRef,
    rightTabsCollapsed || suppressNonChatPanels,
    sidebarExpansionReady && expandsRight,
  );
  const pendingSidebarResizeRef = useRef<{
    scope: RightTabsWidthScope;
    roundedWidth: number;
    alignedLayout: Layout | null;
  } | null>(null);
  const pendingResizeFrameRef = useRef<number | null>(null);
  const prevResizeContextRef = useRef({
    scope: rightTabsWidthScope,
    collapsed: rightTabsCollapsed,
    suppressed: suppressNonChatPanels,
  });
  const captureSidebarResizeSnapshot = useRef<
    () => { scope: RightTabsWidthScope; roundedWidth: number; alignedLayout: Layout | null } | null
  >(() => null);
  const commitSidebarResizeSnapshot = useRef<
    (
      snapshot: { scope: RightTabsWidthScope; roundedWidth: number; alignedLayout: Layout | null },
      isCurrentScope: boolean,
    ) => void
  >(() => undefined);

  if (
    pendingResizeFrameRef.current !== null &&
    (prevResizeContextRef.current.scope !== rightTabsWidthScope ||
      prevResizeContextRef.current.collapsed !== rightTabsCollapsed ||
      prevResizeContextRef.current.suppressed !== suppressNonChatPanels)
  ) {
    pendingSidebarResizeRef.current =
      pendingSidebarResizeRef.current ?? captureSidebarResizeSnapshot.current();
  }
  prevResizeContextRef.current = {
    scope: rightTabsWidthScope,
    collapsed: rightTabsCollapsed,
    suppressed: suppressNonChatPanels,
  };

  captureSidebarResizeSnapshot.current = () => {
    if (!sidebarExpansionReady || !expandsRight || rightTabsCollapsed || suppressNonChatPanels) return null;
    const root = layoutRootRef.current;
    const width = root?.querySelector<HTMLElement>('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0;
    const chat = root?.querySelector<HTMLElement>('[data-panel-drag-root="chat-main"]');
    if (!root || !chat || chat.getBoundingClientRect().width < CHAT_MIN_PX ||
        width < NON_CHAT_FLOOR_PX || width > 16000) return null;
    const roundedWidth = Math.round(width);
    if (rightTabsWidthScope !== 'default') {
      return { scope: rightTabsWidthScope, roundedWidth, alignedLayout: null };
    }
    const latest = window.electronAPI.layout.getStateSync().layout;
    const next = alignExpandedPaneFractions(latest, root.getBoundingClientRect().width) ?? structuredClone(latest);
    return { scope: 'default', roundedWidth, alignedLayout: next };
  };

  commitSidebarResizeSnapshot.current = (snapshot, isCurrentScope) => {
    if (snapshot.scope !== 'default') {
      writeRightTabsPreferredWidth(snapshot.scope, snapshot.roundedWidth);
      if (isCurrentScope) bumpScopedAnchor();
      return;
    }
    const next = snapshot.alignedLayout;
    if (!next || next.content.type !== 'split') return;
    const pane = next.content.children.find((entry) => entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs')?.node;
    if (pane?.type !== 'pane' || pane.preferredWidth === snapshot.roundedWidth) return;
    pane.preferredWidth = snapshot.roundedWidth;
    setLayout(next);
    void window.electronAPI.layout.set(next).catch(() => undefined);
  };

  useLayoutEffect(() => {
    const pending = pendingSidebarResizeRef.current;
    if (pendingResizeFrameRef.current === null || !pending) return;
    if (
      pending.scope === rightTabsWidthScope &&
      !rightTabsCollapsed &&
      !suppressNonChatPanels
    ) {
      return;
    }
    cancelAnimationFrame(pendingResizeFrameRef.current);
    pendingResizeFrameRef.current = null;
    pendingSidebarResizeRef.current = null;
    commitSidebarResizeSnapshot.current(pending, false);
  }, [rightTabsCollapsed, rightTabsWidthScope, suppressNonChatPanels]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onSidebarWindowUserResize?.(() => {
      pendingSidebarResizeRef.current = captureSidebarResizeSnapshot.current();
      if (pendingResizeFrameRef.current !== null) cancelAnimationFrame(pendingResizeFrameRef.current);
      const frameId = requestAnimationFrame(() => {
        if (pendingResizeFrameRef.current !== frameId) return;
        pendingResizeFrameRef.current = null;
        const snapshot = captureSidebarResizeSnapshot.current() ?? pendingSidebarResizeRef.current;
        pendingSidebarResizeRef.current = null;
        if (snapshot) commitSidebarResizeSnapshot.current(snapshot, true);
      });
      pendingResizeFrameRef.current = frameId;
    });
    return () => {
      unsubscribe?.();
      if (pendingResizeFrameRef.current !== null) {
        cancelAnimationFrame(pendingResizeFrameRef.current);
        pendingResizeFrameRef.current = null;
      }
      pendingSidebarResizeRef.current = null;
    };
  }, []);
  const rootStyle = {
    containerType: 'inline-size',
    '--layout-chat-min':
      activeNonChatFloorPx > 0
        ? `min(${CHAT_MIN_PX}px, max(0px, calc(100cqw - ${activeNonChatFloorPx}px)))`
        : `min(${CHAT_MIN_PX}px, 100cqw)`,
  } as CSSProperties;

  useEffect(() => {
    const root = layoutRootRef.current;
    if (!root || suppressNonChatPanels || sidebarPresentation.expandedWidth !== undefined) return;
    let timer: number | null = null;
    const heal = () => {
      timer = null;
      if (document.body.classList.contains('resizing-pane')) {
        schedule();
        return;
      }
      const available = root.getBoundingClientRect().width;
      if (!(available > 0)) return;
      const fixed = normalizeSubMinFractions(layout, available, isPanelKindVisible);
      if (fixed === null) return;
      setLayout(fixed);
      void window.electronAPI.layout.set(fixed).catch(() => undefined);
    };
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(heal, ROOT_WIDTH_SELF_HEAL_SETTLE_MS);
    };

    schedule();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(root);
    if (observer === null) window.addEventListener('resize', schedule);
    return () => {
      observer?.disconnect();
      if (observer === null) window.removeEventListener('resize', schedule);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [ghostSyncVersion, layout, suppressNonChatPanels, sidebarPresentation.expandedWidth]);

  const [maximizedKind, setMaximizedKind] = useState<string | null>(null);

  const autoCollapseCbRef = useRef(onRightTabsAutoCollapse);
  autoCollapseCbRef.current = onRightTabsAutoCollapse;
  useEffect(() => {
    const root = layoutRootRef.current;
    if (
      !root ||
      !onRightTabsAutoCollapse ||
      rightTabsCollapsed ||
      suppressNonChatPanels ||
      maximizedKind !== null
    ) {
      return;
    }
    const collapseFloor = Math.max(activeNonChatFloorPx, RIGHT_TABS_AUTO_COLLAPSE_FLOOR_PX);
    const threshold = CHAT_MIN_PX + collapseFloor;
    let prevWindowWidth = window.innerWidth;
    let wasWideEnough = root.getBoundingClientRect().width >= threshold;
    let collapsedTriggered = false;

    const check = () => {
      if (collapsedTriggered || document.body.classList.contains('resizing-pane')) return;
      const winWidth = window.innerWidth;
      const windowShrank = prevWindowWidth > 0 && winWidth < prevWindowWidth - 2;
      prevWindowWidth = winWidth;
      const available = root.getBoundingClientRect().width;
      if (!(available > 0)) return;
      if (available >= threshold) {
        wasWideEnough = true;
        return;
      }
      if (!windowShrank) return;
      if (wasWideEnough || winWidth < threshold) {
        collapsedTriggered = true;
        autoCollapseCbRef.current?.();
      }
    };

    window.addEventListener('resize', check);
    return () => {
      window.removeEventListener('resize', check);
    };
  }, [
    activeNonChatFloorPx,
    maximizedKind,
    onRightTabsAutoCollapse,
    rightTabsCollapsed,
    suppressNonChatPanels,
  ]);
  const maximizeCtx = useMemo<PanelMaximizeState>(
    () => ({
      maximizedKind,
      toggle: (kind) => setMaximizedKind((cur) => (cur === kind ? null : kind)),
    }),
    [maximizedKind],
  );

  const [liveFractions, setLiveFractions] = useState<Record<string, number> | null>(null);
  const lastHorizontalCommitRef = useRef<Layout | null>(null);
  const lastColumnCommitRef = useRef<Layout | null>(null);
  const handleRootDividerCommitted = useCallback((next: Layout) => {
    lastHorizontalCommitRef.current = next;
    scopedOtherPaneGeometryRef.current = {};
    setLayout(next);
  }, []);
  const handleColumnDividerCommitted = useCallback((next: Layout) => {
    lastColumnCommitRef.current = next;
    setLayout(next);
  }, []);
  const availableWidthHint = useContentAvailableWidth();
  const widthAnchor = useRef<{
    layout: Layout;
    expansion: number;
    scope: RightTabsWidthScope;
    preferredWidth: number | undefined;
    anchorRevision: number;
    width: number;
    otherPanePixels?: Record<string, number>;
  } | null>(null);
  const captureOtherPanePixels = (
    prevAnchor: NonNullable<typeof widthAnchor.current>,
    onlyUnchangedFrom?: Map<string, SplitChildEntry>,
  ): Record<string, number> | undefined => {
    const otherPanePixels: Record<string, number> = {};
    let count = 0;
    for (const entry of expansionEntries) {
      if (containsChat(entry.node)) continue;
      if (entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs') continue;
      if (onlyUnchangedFrom) {
        if (!rootEntryHorizontalSignatureMatch(onlyUnchangedFrom.get(entry.node.id), entry)) continue;
        const retained = prevAnchor.otherPanePixels?.[entry.node.id];
        if (retained === undefined) continue;
        otherPanePixels[entry.node.id] = retained;
        count += 1;
        continue;
      }
      const measured = measuredPanePx(entry.node);
      const fallback =
        prevAnchor.otherPanePixels?.[entry.node.id] ??
        (entry.node.type === 'pane' && entry.node.preferredWidth !== undefined
          ? entry.node.preferredWidth
          : entry.share * prevAnchor.width);
      otherPanePixels[entry.node.id] = measured ?? fallback;
      count += 1;
    }
    return count > 0 ? otherPanePixels : undefined;
  };
  const saveScopedOtherPaneGeometry = (
    scope: RightTabsWidthScope,
    anchorWidth: number,
    otherPanePixels: Record<string, number> | undefined,
  ): void => {
    if (scope === 'default' || !(anchorWidth > 0)) return;
    if (!otherPanePixels) {
      delete scopedOtherPaneGeometryRef.current[scope];
      return;
    }
    const saved: Record<
      string,
      {
        pixels: number;
        anchorWidth: number;
        share: number;
        preferredWidth: number | undefined;
      }
    > = {};
    let count = 0;
    for (const entry of expansionEntries) {
      if (containsChat(entry.node)) continue;
      if (entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs') continue;
      const preferredWidth = entry.node.type === 'pane' ? entry.node.preferredWidth : undefined;
      if (preferredWidth !== undefined) continue;
      const pixels = otherPanePixels[entry.node.id];
      if (pixels === undefined) continue;
      saved[entry.node.id] = {
        pixels,
        anchorWidth,
        share: entry.share,
        preferredWidth,
      };
      count += 1;
    }
    if (count > 0) scopedOtherPaneGeometryRef.current[scope] = saved;
    else delete scopedOtherPaneGeometryRef.current[scope];
  };
  const restoreScopedOtherPanePixels = (
    scope: RightTabsWidthScope,
    targetWidth: number,
  ): Record<string, number> | undefined => {
    if (scope === 'default' || !(targetWidth > 0)) return undefined;
    const saved = scopedOtherPaneGeometryRef.current[scope];
    if (!saved) return undefined;
    const restored: Record<string, number> = {};
    let count = 0;
    for (const entry of expansionEntries) {
      if (containsChat(entry.node)) continue;
      if (entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs') continue;
      const preferredWidth = entry.node.type === 'pane' ? entry.node.preferredWidth : undefined;
      if (preferredWidth !== undefined) continue;
      const record = saved[entry.node.id];
      if (!record || !(record.anchorWidth > 0)) continue;
      if (
        Math.abs(record.share - entry.share) > 1e-6 ||
        record.preferredWidth !== preferredWidth
      ) {
        continue;
      }
      restored[entry.node.id] =
        Math.abs(targetWidth - record.anchorWidth) <= 1
          ? record.pixels
          : record.pixels * (targetWidth / record.anchorWidth);
      count += 1;
    }
    return count > 0 ? restored : undefined;
  };
  if (rightTabsWidthScope !== 'default') {
    if (
      prevScopedWidthByScopeRef.current[rightTabsWidthScope] !== undefined &&
      scopedRightTabsWidth === undefined
    ) {
      delete scopedOtherPaneGeometryRef.current[rightTabsWidthScope];
    }
    prevScopedWidthByScopeRef.current[rightTabsWidthScope] = scopedRightTabsWidth;
  }
  const persistScopedAnchorGeometry = (
    prevAnchor: NonNullable<typeof widthAnchor.current>,
    nextScope: RightTabsWidthScope,
    nextWidth: number,
    nextOtherPanePixels: Record<string, number> | undefined,
  ): void => {
    if (
      prevAnchor.scope !== nextScope &&
      prevAnchor.scope !== 'default' &&
      Math.abs(nextWidth - prevAnchor.width) > 0.5
    ) {
      saveScopedOtherPaneGeometry(prevAnchor.scope, nextWidth, nextOtherPanePixels);
    }
    if (nextScope === 'default') return;
    if (prevAnchor.scope === nextScope) {
      if (scopedRightTabsWidth === undefined && prevAnchor.preferredWidth !== undefined) {
        delete scopedOtherPaneGeometryRef.current[nextScope];
      } else {
        saveScopedOtherPaneGeometry(nextScope, nextWidth, nextOtherPanePixels);
      }
      return;
    }
    if (!nextOtherPanePixels || !(nextWidth > 0)) return;
    const hasTransferredDeviation = expansionEntries.some((entry) => {
      if (containsChat(entry.node)) return false;
      if (entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs') return false;
      if (entry.node.type === 'pane' && entry.node.preferredWidth !== undefined) return false;
      const pixels = nextOtherPanePixels[entry.node.id];
      return pixels !== undefined && Math.abs(pixels - entry.share * nextWidth) > 0.5;
    });
    if (hasTransferredDeviation) {
      saveScopedOtherPaneGeometry(nextScope, nextWidth, nextOtherPanePixels);
    }
  };
  if (rightTabsCollapsed && widthAnchor.current && widthAnchor.current.scope !== 'default') {
    const width = layoutRootRef.current?.getBoundingClientRect().width ?? 0;
    if (width > 0 && Math.abs(width - widthAnchor.current.width) > 0.5) {
      saveScopedOtherPaneGeometry(widthAnchor.current.scope, width, captureOtherPanePixels(widthAnchor.current));
    }
  }
  const expandedWidth = sidebarPresentation.expandedWidth;
  if (expandedWidth === undefined) widthAnchor.current = null;
  else if (widthAnchor.current?.expansion !== expandedWidth) {
    widthAnchor.current = {
      layout,
      expansion: expandedWidth,
      scope: rightTabsWidthScope,
      preferredWidth: scopedRightTabsWidth,
      anchorRevision: scopedAnchorRevision,
      width: expandedWidth,
      otherPanePixels: restoreScopedOtherPanePixels(rightTabsWidthScope, expandedWidth),
    };
  } else if (widthAnchor.current.layout !== layout) {
    const prevAnchor = widthAnchor.current;
    const isRootHorizontalCommit = lastHorizontalCommitRef.current === layout;
    const isColumnCommit = lastColumnCommitRef.current === layout;
    const isExplicitReset = lastResetLayoutRef.current === layout;
    const prevRootEntries =
      prevAnchor.layout.content.type === 'split' && prevAnchor.layout.content.direction === 'row'
        ? visibleSplitChildren(prevAnchor.layout.content.children)
        : [];
    const rootHorizontalUnchanged =
      !isRootHorizontalCommit &&
      !isExplicitReset &&
      prevRootEntries.length === expansionEntries.length &&
      expansionEntries.every(
        (entry, index) =>
          prevRootEntries[index]?.node.id === entry.node.id &&
          rootEntryHorizontalSignatureMatch(prevRootEntries[index], entry),
      );
    const scopeUnchanged =
      prevAnchor.scope === rightTabsWidthScope &&
      prevAnchor.preferredWidth === scopedRightTabsWidth &&
      prevAnchor.anchorRevision === scopedAnchorRevision;
    if (isColumnCommit && rootHorizontalUnchanged && scopeUnchanged) {
      widthAnchor.current = {
        ...prevAnchor,
        layout,
      };
    } else if (isColumnCommit && rootHorizontalUnchanged) {
      const nextWidth = layoutRootRef.current?.getBoundingClientRect().width || expandedWidth;
      const nextOtherPanePixels = captureOtherPanePixels(prevAnchor);
      widthAnchor.current = {
        layout,
        expansion: expandedWidth,
        scope: rightTabsWidthScope,
        preferredWidth: scopedRightTabsWidth,
        anchorRevision: scopedAnchorRevision,
        width: nextWidth,
        otherPanePixels: nextOtherPanePixels,
      };
      persistScopedAnchorGeometry(prevAnchor, rightTabsWidthScope, nextWidth, nextOtherPanePixels);
    } else {
      if (isRootHorizontalCommit || isExplicitReset) {
        scopedOtherPaneGeometryRef.current = {};
      }
      const prevEntryById = new Map(prevRootEntries.map((entry) => [entry.node.id, entry]));
      widthAnchor.current = {
        layout,
        expansion: expandedWidth,
        scope: rightTabsWidthScope,
        preferredWidth: scopedRightTabsWidth,
        anchorRevision: scopedAnchorRevision,
        width: layoutRootRef.current?.getBoundingClientRect().width || expandedWidth,
        otherPanePixels:
          isRootHorizontalCommit || isExplicitReset
            ? undefined
            : captureOtherPanePixels(prevAnchor, prevEntryById),
      };
    }
  } else if (
    widthAnchor.current.scope !== rightTabsWidthScope ||
    widthAnchor.current.preferredWidth !== scopedRightTabsWidth ||
    widthAnchor.current.anchorRevision !== scopedAnchorRevision
  ) {
    const prevAnchor = widthAnchor.current;
    const nextWidth = layoutRootRef.current?.getBoundingClientRect().width || expandedWidth;
    const nextOtherPanePixels = captureOtherPanePixels(prevAnchor);
    widthAnchor.current = {
      layout,
      expansion: expandedWidth,
      scope: rightTabsWidthScope,
      preferredWidth: scopedRightTabsWidth,
      anchorRevision: scopedAnchorRevision,
      width: nextWidth,
      otherPanePixels: nextOtherPanePixels,
    };
    persistScopedAnchorGeometry(prevAnchor, rightTabsWidthScope, nextWidth, nextOtherPanePixels);
  }
  const anchoredWidth = widthAnchor.current?.width;
  const anchoredOtherPanePixels = widthAnchor.current?.otherPanePixels;
  const rootWidths = useMemo(
    () =>
      computeRootWidths(
        layout,
        liveFractions,
        anchoredWidth,
        rightTabsWidthScope,
        scopedRightTabsWidth,
        anchoredOtherPanePixels,
      ),
    [
      layout,
      liveFractions,
      ghostSyncVersion,
      anchoredWidth,
      rightTabsWidthScope,
      scopedRightTabsWidth,
      anchoredOtherPanePixels,
    ],
  );

  useEffect(() => {
    if (maximizedKind === null || suppressNonChatPanels) return;
    const present =
      containsPanelKind(layout.content, maximizedKind) && isPanelKindVisible(maximizedKind);
    if (!present) setMaximizedKind(null);
  }, [layout, ghostSyncVersion, maximizedKind, suppressNonChatPanels]);

  const content = layout.content;
  const isColumnRoot = content.type === 'split' && content.direction === 'column';
  let body: ReactNode;
  if (content.type === 'split') {
    const ledger = activeSplitLedger(content.children);
    const visible = ledger.entries.filter((e) => !suppressNonChatPanels || containsChat(e.node));
    const rendered = suppressNonChatPanels ? visible : ledger.mounted;
    const leftmostIndex = visible.findIndex(
      ({ node }) => !isNodeCollapsedByRightTabs(node, rightTabsCollapsed),
    );
    const usesMainLayoutMaximize =
      !isColumnRoot &&
      visible.some(({ node }) => node.type === 'pane' && node.panelKind === 'right-tabs') &&
      visible.every(
        ({ node }) => node.type === 'pane' && (node.panelKind === 'chat-main' || node.panelKind === 'right-tabs'),
      );
    const effectiveMaximizedKind =
      maximizedKind ??
      (!usesMainLayoutMaximize && rightTabsMaximized && !rightTabsCollapsed && !suppressNonChatPanels
        ? 'right-tabs'
        : null);
    const maximizedEntry =
      effectiveMaximizedKind === null
        ? undefined
        : visible.find((entry) => containsPanelKind(entry.node, effectiveMaximizedKind));
    const isCollapsedRootRightTabs = (entry: SplitChildEntry): boolean =>
      isNodeCollapsedByRightTabs(entry.node, rightTabsCollapsed) &&
      (isColumnRoot || entry.node.type === 'split');
    const activeColumnEntries = isColumnRoot
      ? rendered.filter((entry) => !entry.parked && !isCollapsedRootRightTabs(entry))
      : [];
    const activeColumnScale = activeColumnEntries.reduce((sum, entry) => sum + entry.fraction, 0);
    const items: ReactNode[] = [];
    let prev: SplitChildEntry | null = null;
    let activeIndex = -1;
    rendered.forEach((entry) => {
      if (!entry.parked) activeIndex += 1;
      const i = entry.parked ? -1 : activeIndex;
      const isMaximizedEntry = entry === maximizedEntry;
      const hiddenByMaximize = maximizedEntry !== undefined && !isMaximizedEntry;
      const collapsedRightTabs = isCollapsedRootRightTabs(entry);
      const hiddenFromFlow = entry.parked || collapsedRightTabs;
      const collapsed = hiddenFromFlow || hiddenByMaximize;
      const isRowSplit = entry.node.type === 'split' && content.direction === 'row';

      if (prev !== null && !hiddenFromFlow && !maximizedEntry) {
        if (content.direction === 'row') {
          items.push(
            <RootDivider
              key={`divider-${entry.node.id}`}
              layout={layout}
              splitId={content.id}
              left={prev}
              right={entry}
              visibleSiblings={visible}
              availableWidthHint={availableWidthHint}
              availableWidthRootRef={layoutRootRef}
              shareScale={ledger.scale}
              preserveChatWidth={
                anchoredWidth !== undefined ||
                rightTabsWidthScope !== 'default' ||
                expansionEntries.some(
                  ({ node }) => node.type === 'pane' && node.preferredWidth !== undefined,
                )
              }
              nonChatFloorPx={activeNonChatFloorPx}
              rightTabsCollapsed={rightTabsCollapsed || suppressNonChatPanels}
              rightTabsWidthScope={rightTabsWidthScope}
              scopedRightTabsWidth={scopedRightTabsWidth}
              onScopedWidthCommitted={bumpScopedAnchor}
              onLive={setLiveFractions}
              onCommitted={handleRootDividerCommitted}
            />,
          );
        } else {
          items.push(
            <StaticDivider
              key={`divider-${entry.node.id}`}
              direction={content.direction}
              id={entry.node.id}
            />,
          );
        }
      }

      const columnShare =
        isColumnRoot && !hiddenFromFlow
          ? activeColumnScale > 0
            ? entry.fraction / activeColumnScale
            : 1 / Math.max(1, activeColumnEntries.length)
          : entry.share;
      const share = liveFractions?.[entry.node.id] ?? columnShare;
      const fillsColumnRoot =
        isColumnRoot && !hiddenFromFlow && (isMaximizedEntry || activeColumnEntries.length === 1);
      let wrapperClassName: string;
      let wrapperStyle: CSSProperties | undefined;
      if (collapsed) {
        wrapperClassName =
          content.direction === 'column'
            ? 'flex h-0 min-h-0 w-full min-w-0 flex-none overflow-hidden'
            : 'flex h-full min-h-0 w-0 min-w-0 flex-none overflow-hidden';
      } else if (isMaximizedEntry || fillsColumnRoot) {
        wrapperClassName =
          content.direction === 'column'
            ? 'flex w-full min-h-0 min-w-0 flex-1 overflow-hidden'
            : 'flex h-full min-h-0 min-w-0 flex-1 overflow-hidden';
      } else if (isColumnRoot) {
        wrapperClassName = 'flex w-full min-h-0 min-w-0 shrink overflow-hidden';
        wrapperStyle = { flexBasis: `${share * 100}%` };
      } else if (isRowSplit) {
        const elastic = containsChat(entry.node);
        wrapperClassName = elastic
          ? 'flex h-full min-h-0 min-w-[var(--layout-chat-min,min(400px,100%))] flex-1 overflow-hidden'
          : 'flex h-full min-h-0 min-w-0 shrink overflow-hidden';
        wrapperStyle = elastic ? undefined : { width: rootWidths.splitWidths[entry.node.id] };
      } else {
        wrapperClassName = 'contents';
      }

      const childAtWindowTop = collapsed
        ? false
        : isColumnRoot
          ? isMaximizedEntry
            ? true
            : i === leftmostIndex
          : true;
      const childAtWindowLeft = collapsed
        ? false
        : isMaximizedEntry || isColumnRoot
          ? true
          : i === leftmostIndex;

      items.push(
        <div
          key={entry.node.id}
          data-layout-root-child-id={entry.node.id}
          aria-hidden={collapsed || undefined}
          inert={collapsed || undefined}
          className={wrapperClassName}
          style={wrapperStyle}
        >
          <NodeView
            node={entry.node}
            fillPane={isRowSplit || isColumnRoot || isMaximizedEntry}
            atWindowTop={childAtWindowTop}
            atWindowLeft={childAtWindowLeft}
            liveFractions={liveFractions}
            maximizedKind={isMaximizedEntry ? effectiveMaximizedKind : null}
            chatOnly={isRowSplit || isColumnRoot ? suppressNonChatPanels : undefined}
            rightTabsCollapsed={rightTabsCollapsed}
            onLive={setLiveFractions}
            onCommitted={handleColumnDividerCommitted}
          />
        </div>,
      );
      if (!hiddenFromFlow) prev = entry;
    });
    body = <>{items}</>;
  } else {
    body = (
      <NodeView
        node={content}
        liveFractions={liveFractions}
        maximizedKind={maximizedKind}
        rightTabsCollapsed={rightTabsCollapsed}
        onLive={setLiveFractions}
        onCommitted={handleColumnDividerCommitted}
      />
    );
  }
  return (
    <PanelMaximizeContext.Provider value={maximizeCtx}>
      <PaneWidthProvider value={rootWidths.panelWidths}>
        <div
          ref={layoutRootRef}
          data-layout-root=""
          data-testid="layout-root-content"
          className={
            isColumnRoot
              ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
              : 'flex min-w-0 flex-1 overflow-hidden'
          }
          style={rootStyle}
        >
          <SidebarPresentationContext.Provider value={expandsRight ? sidebarPresentation : null}>
            {body}
          </SidebarPresentationContext.Provider>
        </div>
      </PaneWidthProvider>
    </PanelMaximizeContext.Provider>
  );
}
