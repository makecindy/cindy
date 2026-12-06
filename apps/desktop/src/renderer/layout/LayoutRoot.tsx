import {
  memo,
  useEffect,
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
  tabGroupIdFromPanelKind,
  transferSplitFraction,
  transferSplitFractionRelay,
  type Layout,
  type LayoutNode,
  type PaneNode,
} from '../../shared/layoutTree';
import { RIGHT_SIDEBAR_MIN_WIDTH } from '../hooks/useRightSidebarResize';
import { SidebarPresentationContext, useSidebarPresentation } from './sidebarPresentation';
import { sidebarExpansionWidth } from './sidebarExpansion';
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

/**
 * LayoutRoot —— 主界面布局树的渲染引擎入口。
 *
 * 布局树不变量见 docs/dev-rules/architecture-invariants.md。
 *
 * 职责(随 Step B / C 逐步扩展):
 * - 首帧同步拉取布局(sendSync,规则 7:第一帧就是用户布局,禁止默认→用户布局跳变);
 * - 订阅 layout:changed 热更新(set/reset 后全窗口广播);
 * - 按 content 树渲染 pane 的**顺序与在场**;未注册 kind(未安装的意识残留)
 *   整个 pane 不渲染、空间自然回流;
 * - **分割线与宽度主权**:相邻可见面板之间有且仅有一条引擎分割线,每条
 *   分割线都是拖宽把手 —— 拖动把 delta 在缝两侧邻居的份额之间转移
 *   (只动邻居,其余面板不受影响),拖动中走本地瞬时值实时跟手,松手才写树
 *   持久化;双击缝 = 两侧份额均分。非 chat 面板的像素宽 = **在场份额** × 可用宽
 *   (经 PaneWidthContext 下发,面板消费);chat-main 弹性吸收剩余(flex-1)。
 * - **在场份额(active share)**:树上的 fraction 是"全体 pane"的账本,而不渲染的
 *   pane(未安装残留 / 已抽离 / 已最小化)那份地方实际被弹性的 chat 吸收 ——
 *   账本与画面脱钩后,像素换算与拖缝余量全都失真。引擎因此一律按
 *   `share = fraction / Σ在场 fraction` 计算(见 activeSplitLedger),隐藏面板的
 *   fraction 一字不动(位置与宽度记忆保留,重装/合并/恢复即原位复活,
 *   architecture-invariants §3)。
 *
 * 实现细节 —— root split 在专属的内容区 flex 容器内扁平化:根分割自身不再额外
 * 产生容器 div,children(含分割线)直接作为内容区容器的 flex 子项。该容器把百分比
 * 解析口径钉在“窗口减去左侧栏”的剩余宽度；嵌套 split 走通用容器渲染,
 * 其分割线暂为静态(嵌套布局今天不存在,交互化随真实需求补)。
 */

/** 可用宽兜底(MainLayout 测量尚未就绪的首帧)。 */
const AVAILABLE_WIDTH_FALLBACK = 1200;
/** chat-main 的常规最小像素宽（宽窗下保底 400px；窄窗经 --layout-chat-min / effectiveChatMinPx 按余量让步）。 */
const CHAT_MIN_PX = 400;
/** live resize 停稳后再校正 clamp 与份额账本，避免把连续像素变化回灌 React。 */
const ROOT_WIDTH_SELF_HEAL_SETTLE_MS = 120;
/**
 * 非 chat 面板的兜底最小宽(2026-07-09 Lizi 定案:**只有聊天区有硬下限,
 * 其它面板一律自由拉**)。这个值不是产品下限,只防"拖到窄得抓不住把手/
 * 标准头挤爆";manifest 与树上的 minWidth 自此降级为注入时的初始宽度参考,
 * 不再参与拖缝钳制与渲染 clamp。
 */
const NON_CHAT_FLOOR_PX = 120;
/** 窗口拉窄自动收起右栏时的最小可读参考宽（不强制撑宽用户手动拖窄的右栏）。 */
export const RIGHT_TABS_AUTO_COLLAPSE_FLOOR_PX = RIGHT_SIDEBAR_MIN_WIDTH;
/** 聊天列里非聊天格的最小像素高(同宽度口径:只防拖丢,不是产品下限)。 */
const GRID_PANE_MIN_HEIGHT_PX = 120;

/**
 * pane 是否在本窗口挂载:未注册 kind(历史遗留的插件停靠面板 `ghost:*`、未安装
 * 面板的残留)不渲染 —— 树数据一律保留(architecture-invariants「未注册的面板
 * 允许保留在存档中但不渲染」)。停放中的 kind 仍挂载(见 isPanelKindVisible)。
 */
function isPanelKindMounted(kind: string): boolean {
  return getPanelKind(kind) !== null;
}

/**
 * pane 是否占布局空间:已挂载且未停放。停放(registry `setPanelKindParked`)的 pane 保持
 * 挂载但容器 0 宽 / 0 高、不画分割线、不进份额账本 —— 路由离开聊天页时边页签组靠它
 * 保住 webview,不被卸载重建(#8081)。账本、分割线、自愈、撑满态一律按这个口径。
 */
function isPanelKindVisible(kind: string): boolean {
  return isPanelKindMounted(kind) && !isPanelKindParked(kind);
}

/**
 * 该节点是不是「聊天区所在的根级区域」:聊天区自己,或包着它与上下页签组的
 * `chat-column` 纵向分割。根横排里只有这一块是弹性的(flex-1 吸收剩余宽度),
 * 其余根 child 按份额给像素宽;拖缝压缩聊天区的接力口径也以它为准。
 */
function containsChat(node: LayoutNode): boolean {
  if (node.type === 'pane') return node.panelKind === 'chat-main';
  return node.children.some((child) => containsChat(child.node));
}

/** 单个 pane 的挂载点:查注册表渲染;不可见 kind = 隐藏(数据保留在树里)。 */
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
  /** 树上的原始份额(写树寻址用)。 */
  fraction: number;
  /** 在场份额:只在渲染中的兄弟之间分配 100%(Σ在场 share = 1)。渲染与拖缝都用它。停放项为 0。 */
  share: number;
  /** 停放:挂载但不占空间(见 isPanelKindVisible)。 */
  parked: boolean;
  node: LayoutNode;
}

interface ActiveSplitLedger {
  /** 在场子项(未注册/已抽离/已最小化/停放的 pane 已剔除),保留树内原始下标。 */
  entries: SplitChildEntry[];
  /**
   * 挂载子项 = 在场子项 + 停放子项,按树序;在场项与 `entries` 是同一批对象。渲染用它保证
   * 停放项原位保持挂载(换位 / 换父会让 webview 宿主重载),分割线与份额只看 `entries`。
   */
  mounted: SplitChildEntry[];
  /**
   * Σ在场 fraction —— 在场份额与树份额之间的比例尺:`树份额 = share × scale`。
   * 缝把手把份额增量写回树时必须乘它,否则隐藏面板占着的那份会被重复计算。
   */
  scale: number;
}

/** split 只有至少一个后代 pane 在场时才占布局空间。 */
function isLayoutNodeVisible(node: LayoutNode): boolean {
  if (node.type === 'pane') return isPanelKindVisible(node.panelKind);
  return node.children.some((child) => isLayoutNodeVisible(child.node));
}

/** split 只要有一个后代 pane 挂载(含停放)就需要渲染。 */
function isLayoutNodeMounted(node: LayoutNode): boolean {
  if (node.type === 'pane') return isPanelKindMounted(node.panelKind);
  return node.children.some((child) => isLayoutNodeMounted(child.node));
}

/**
 * 在场份额账本:过滤出可见子项并把份额在它们之间归一化(见文件头「在场份额」)。
 * 隐藏子项的 fraction 不参与分配、也不被改写。
 */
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
          // scale 异常(空分割 / 全零份额)时退化为均分,不产出 NaN 宽度。
          share: scale > 0 ? e.fraction / scale : 1 / Math.max(1, visible.length),
          parked: false,
        }
      : { ...e, share: 0, parked: true },
  );
  return { scale, mounted, entries: mounted.filter((e) => !e.parked) };
}

/** 过滤出可见子项(未注册/已抽离 kind 的 pane 不可见),保留树内原始下标供 fraction 操作寻址。 */
function visibleSplitChildren(
  children: { fraction: number; node: LayoutNode }[],
): SplitChildEntry[] {
  return activeSplitLedger(children).entries;
}

/**
 * 聊天区有效最小像素宽：宽窗保持 CHAT_MIN_PX(400px) 硬下限；内容区变窄、
 * `400 + 展开中非 chat 兄弟下限之和 > available` 时按余量让步，避免挤压兄弟到 0 宽
 * 或把多面板布局顶出 overflow-hidden。
 */
export function effectiveChatMinPx(available: number, nonChatFloorPx = 0): number {
  if (!(available > 0)) return CHAT_MIN_PX;
  return Math.min(CHAT_MIN_PX, Math.max(0, available - Math.max(0, nonChatFloorPx)));
}

/** 面板的最小像素宽:chat 常规下限 400(窄窗经 effectiveChatMinPx 让步),其余只有防拖丢兜底(见 NON_CHAT_FLOOR_PX)。 */
function paneMinPx(node: LayoutNode): number {
  if (node.type === 'pane' && node.panelKind === 'chat-main') return CHAT_MIN_PX;
  if (node.type === 'pane') return NON_CHAT_FLOOR_PX;
  const childMins = node.children.map((child) => paneMinPx(child.node));
  return node.direction === 'row'
    ? childMins.reduce((sum, value) => sum + value, 0)
    : Math.max(NON_CHAT_FLOOR_PX, ...childMins);
}

/** 聊天列里各格的最小像素高:聊天区保底一屏输入区,其余只防拖丢。 */
const CHAT_MIN_HEIGHT_PX = 200;
function paneMinHeightPx(node: LayoutNode): number {
  if (node.type === 'pane') return node.panelKind === 'chat-main' ? CHAT_MIN_HEIGHT_PX : GRID_PANE_MIN_HEIGHT_PX;
  const childMins = node.children.map((child) => paneMinHeightPx(child.node));
  return node.direction === 'column'
    ? childMins.reduce((sum, value) => sum + value, 0)
    : Math.max(GRID_PANE_MIN_HEIGHT_PX, ...childMins);
}

/**
 * 布局自愈(纯函数):把"份额折算像素低于面板最小宽"的非 chat 面板份额抬到
 * 最小宽对应值,差额由弹性的 chat 捐出;无需修正返回 null。
 *
 * 为什么需要:树里的份额可以合法地低于最小宽折算值(装入时的初始份额在小
 * 窗口下不够、历史操作残留等),渲染端的 clamp 保底会让**画面(240px)与
 * 账本(fraction)对不上** —— 拖缝按账本起步,就出现"先空拖一段、面板突然
 * 跳大"的体感(2026-07-08 Lizi 实测)。自愈让两者始终一致,拖动从第一像素
 * 就跟手。chat 捐到自身最小宽以下时放弃(极端小窗口,保底 clamp 兜底)。
 *
 * 判定与写回都在**在场份额**口径上做(见文件头):隐藏 pane 占着的份额不算在
 * 谁头上,否则会把画面其实够宽的面板误判成"吃不饱"而无谓改写账本。
 */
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
  // 在场份额的比例尺(share × scale = 树份额)。此处不能复用 activeSplitLedger:
  // 自愈是纯函数,可见性判定由入参 isRegistered 提供(测试注入)。
  const scale = children
    .filter((c) => nodeIsRegistered(c.node))
    .reduce((sum, c) => sum + c.fraction, 0);
  if (!(scale > 0)) return null;

  let neededTotal = 0; // 在场份额口径的缺口总额
  const bumps = new Map<number, number>(); // treeIndex → 目标在场份额
  children.forEach((child, index) => {
    const node = child.node;
    if (containsChat(node)) return;
    if (!nodeIsRegistered(node)) return; // 隐藏面板/空 grid 不渲染,不参与自愈
    const minShare = paneMinPx(node) / avail;
    const share = child.fraction / scale;
    if (share >= minShare) return;
    bumps.set(index, minShare);
    neededTotal += minShare - share;
  });
  if (bumps.size === 0) return null;

  const chatAfter = children[chatIndex].fraction / scale - neededTotal;
  if (chatAfter * avail < CHAT_MIN_PX) return null; // 窗口真不够宽,维持 clamp 保底

  const next = structuredClone(layout);
  const nextChildren = (next.content as { children: { fraction: number }[] }).children;
  // 回写乘 scale:在场份额之和保持为 scale,隐藏面板那份不受影响,整树仍归一。
  for (const [index, target] of bumps) nextChildren[index].fraction = target * scale;
  nextChildren[chatIndex].fraction = chatAfter * scale;
  return next;
}

/**
 * 按树(+ 拖动中的瞬时覆盖)计算根分割里各非 chat 面板的像素宽 = **在场份额** ×
 * 可用宽。chat-main 不进表(弹性 flex-1 吸收剩余);上限给中间留出 chat 的最小宽。
 * live 覆盖里存的同样是在场份额(拖动与渲染同一口径)。
 */
interface RootWidthState {
  panelWidths: Record<string, string>;
  splitWidths: Record<string, string>;
}

function computeRootWidths(
  layout: Layout, live: Record<string, number> | null, anchoredWidth?: number,
): RootWidthState {
  const panelWidths: Record<string, string> = {};
  const splitWidths: Record<string, string> = {};
  if (layout.content.type !== 'split' || layout.content.direction !== 'row') {
    return { panelWidths, splitWidths };
  }
  for (const entry of visibleSplitChildren(layout.content.children)) {
    const node = entry.node;
    if (containsChat(node)) continue;
    const share = live?.[node.id] ?? entry.share;
    const min = paneMinPx(node);
    // Resolve every consumer against the dedicated layout-content query container. A plain `%`
    // would be relative to each consumer's immediate parent, so GhostPanel's inner section would
    // accidentally apply the root share a second time. cqw keeps the shell and content aligned
    // without restoring a ResizeObserver → React state round-trip during live window resizing.
    const savedPixels = !live && node.type === 'pane' ? node.preferredWidth : undefined;
    const anchoredPixels = anchoredWidth === undefined ? null :
      Math.max(min, Math.min(savedPixels ?? share * anchoredWidth, anchoredWidth - CHAT_MIN_PX));
    // Window widens above anchor -> right-tabs absorbs extra width (keeps chat anchored).
    // Window narrows below anchor -> right-tabs holds its preferred pixel width so middle chat
    // compresses FIRST down to CHAT_MIN_PX (400px), instead of crushing the right panel first.
    const preferred = anchoredPixels === null
      ? savedPixels === undefined ? `${share * 100}cqw` : `${savedPixels}px`
      : node.type === 'pane' && node.panelKind === 'right-tabs'
        ? `max(${anchoredPixels}px, calc(100cqw - ${anchoredWidth! - anchoredPixels}px))`
        : `${anchoredPixels}px`;
    const width = `clamp(${min}px, ${preferred}, calc(100cqw - ${CHAT_MIN_PX}px))`;
    if (node.type === 'pane') panelWidths[node.panelKind] = width;
    else splitWidths[node.id] = width;
  }
  return { panelWidths, splitWidths };
}

/** 嵌套 split 用的静态分割线(嵌套布局今天不存在;交互化随真实需求补)。 */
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

/** 根横排里可被停放的 pane:左边页签组(上下组在聊天列里,列的格子本来就有稳定容器)。 */
function isParkablePaneNode(node: LayoutNode): boolean {
  if (node.type !== 'pane') return false;
  const groupId = tabGroupIdFromPanelKind(node.panelKind);
  return groupId !== null && groupId !== 'right';
}

function containsPanelKind(node: LayoutNode, kind: string): boolean {
  if (node.type === 'pane') return node.panelKind === kind;
  return node.children.some((child) => containsPanelKind(child.node, kind));
}

interface NodeViewProps {
  node: LayoutNode;
  fillPane?: boolean;
  atWindowTop?: boolean;
  /** 本节点是否贴着内容区左边(根横排里的第一块,及它的聊天列里的全部格)。 */
  atWindowLeft?: boolean;
  liveFractions: Record<string, number> | null;
  maximizedKind: string | null;
  /** 接管态(设置页):聊天列里只渲染聊天区,上下页签组连同横缝一起不画。 */
  chatOnly?: boolean;
  onLive: (live: Record<string, number> | null) => void;
  onCommitted: (layout: Layout) => void;
}

/** 递归节点渲染:pane → PanelHost;column split → 插件 grid + 可拖横缝。 */
function NodeView({
  node,
  fillPane = false,
  atWindowTop = true,
  atWindowLeft = true,
  liveFractions,
  maximizedKind,
  chatOnly = false,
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
  // 停放项(parked)原位渲染成 0 尺寸的容器:同 key 同类型,停放 / 解除停放不重挂载;
  // 分割线与「第一格」判定只看在场项。
  const rendered = chatOnly
    ? ledger.entries.filter((entry) => containsChat(entry.node))
    : ledger.mounted;
  const items: ReactNode[] = [];
  let previous: SplitChildEntry | null = null;
  let activeIndex = -1;
  rendered.forEach((entry) => {
    if (!entry.parked) activeIndex += 1;
    const i = entry.parked ? -1 : activeIndex;
    const entryHasMaximized =
      maximizedKind !== null && containsPanelKind(entry.node, maximizedKind);
    if (previous !== null && !entry.parked && maximizedKind === null) {
      items.push(
        node.direction === 'column' ? (
          <ColumnDivider
            key={`divider-${entry.node.id}`}
            splitId={node.id}
            top={previous}
            bottom={entry}
            containerRef={splitRef}
            shareScale={ledger.scale}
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
    const share = liveFractions?.[entry.node.id] ?? entry.share;
    const hiddenByMaximize = maximizedKind !== null && !entryHasMaximized;
    const collapsed = hiddenByMaximize || entry.parked;
    const childAtWindowTop =
      atWindowTop &&
      !entry.parked &&
      (node.direction === 'row' || (maximizedKind !== null ? entryHasMaximized : i === 0));
    const childAtWindowLeft =
      atWindowLeft &&
      !entry.parked &&
      (node.direction === 'column' || (maximizedKind !== null ? entryHasMaximized : i === 0));
    // 接管态下列里只剩聊天区一格:撑满整列,不按旧份额留空。
    const fillsColumn = entryHasMaximized || (chatOnly && rendered.length === 1);
    items.push(
      <div
        key={entry.node.id}
        data-layout-node-id={entry.node.id}
        aria-hidden={entry.parked || undefined}
        inert={entry.parked || undefined}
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
          onLive={onLive}
          onCommitted={onCommitted}
        />
      </div>,
    );
    if (!entry.parked) previous = entry;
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
  /**
   * 在场份额与树份额的比例尺(Σ在场 fraction)。份额增量写回树时要乘它 ——
   * 隐藏面板占着的那份不参与分配,也不该被拖动改写(见文件头「在场份额」)。
   */
  shareScale: number;
}

interface RootDividerProps extends RootDividerPropsExtra {
  /** 当前 Renderer 布局快照；起拖时用于同步对齐尚未自愈的 clamp 份额。 */
  layout: Layout;
  splitId: string;
  left: SplitChildEntry;
  right: SplitChildEntry;
  /** 同一分割的全部在场子项(含缝两侧):压缩 chat 的接力出账要按实测宽找出折叠兄弟。 */
  visibleSiblings: SplitChildEntry[];
  /** 测试/嵌入宿主可提供的可用宽提示；生产起拖时直接测量内容区容器。 */
  availableWidthHint: number | null;
  /** 根 split 所在的内容区；生产起拖时以它为像素/份额换算口径。 */
  availableWidthRootRef: RefObject<HTMLDivElement | null>;
  /** 拖动中的瞬时**在场份额**覆盖(paneId → share);null = 结束。 */
  onLive: (live: Record<string, number> | null) => void;
  /** 提交后的乐观本地树更新(广播随后回声同一棵树)。 */
  onCommitted: (layout: Layout) => void;
  preserveChatWidth?: boolean;
  /** 当前展开中的非 chat 根级兄弟下限之和（含 1px 分割线），用于窄窗下计算聊天区让步下限。 */
  nonChatFloorPx?: number;
}

/** 压缩 chat 提交的接力计划(见 RootDivider.chatShrinkPlan)。 */
interface RelayPlan {
  /** 出账下标序:chat 在前,折叠兄弟按树序在后;各自保 0.05 下限。 */
  sources: number[];
  /** 进账方(缝的另一侧)。 */
  receiver: number;
}


/** 起拖时实测某布局节点的宽；split 量自己的 grid 列壳，pane 量标准拖拽根。 */
function measuredPanePx(node: LayoutNode): number | null {
  const width = rawPanePx(node);
  return width !== null && width > 0 ? width : null;
}

/**
 * 同上,但**元素缺失(返回 null)与实测为 0(返回 0)分开**:折叠成 0 宽的面板
 * 实测恰为 0 —— 接力出账要认出它们;元素根本不在 DOM(未挂载)才是 null。
 */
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

/** Rebase a divider gesture on the widths left by native window resizing. */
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
  let used = 0;
  for (const { entry, width } of widths) {
    const fraction = Math.max(MIN_SPLIT_CHILD_FRACTION, width! / available * ledger.scale);
    next.content.children[entry.treeIndex].fraction = fraction;
    used += fraction;
  }
  const remaining = ledger.scale - used;
  if (remaining < MIN_SPLIT_CHILD_FRACTION) return null;
  next.content.children[chat.treeIndex].fraction = remaining;
  return next;
}

/**
 * 根分割的交互式分割线:1px 缝 + 7px 隐形抓握区。拖动在缝两侧邻居之间转移
 * 在场份额(三重余量夹取,见 sideRoomShare),拖动中只更新瞬时覆盖(不写 IPC),
 * 松手经 transferSplitFraction 一次性写树;双击 = 两侧份额均分。
 */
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
}: RootDividerProps): ReactNode {
  const [hover, setHover] = useState(false);
  const draggingRef = useRef(false);
  const activeDragCancelRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    activeDragCancelRef.current?.();
  }, []);

  /** amountToLeft:**在场份额**增量(> 0 = 左侧变宽);写树前乘 shareScale 换成树份额。 */
  const commit = (amountToLeft: number, relay: RelayPlan | null, baseLayout?: Layout) => {
    const treeAmount = amountToLeft * shareScale;
    if (treeAmount === 0) return;
    // 压缩 chat 的提交走接力:chat 先扣到 0.05 下限,差额由折叠兄弟出账 ——
    // 拖动夹取已保证按同一来源序必可表达,不会整单被拒回弹(见 chatShrinkPlan)。
    const compressingChat =
      relay !== null && (relay.receiver === right.treeIndex ? treeAmount < 0 : treeAmount > 0);
    try {
      const current = baseLayout ?? window.electronAPI.layout.getStateSync().layout;
      const op = compressingChat
        ? transferSplitFractionRelay(
            current,
            splitId,
            relay!.sources,
            relay!.receiver,
            Math.abs(treeAmount),
          )
        : treeAmount > 0
          ? transferSplitFraction(current, splitId, right.treeIndex, left.treeIndex, treeAmount)
          : transferSplitFraction(current, splitId, left.treeIndex, right.treeIndex, -treeAmount);
      if (!op.applied) return;
      if (op.layout.content.type === 'split' && op.layout.content.direction === 'row' &&
          [left, right].some((entry) => entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs')) {
        const available = availableWidthRootRef.current?.getBoundingClientRect().width || availableWidthHint || 0;
        const entry = activeSplitLedger(op.layout.content.children).entries.find(
          (item) => item.node.type === 'pane' && item.node.panelKind === 'right-tabs');
        if (entry?.node.type === 'pane' && available > 0) {
          const chatMin = effectiveChatMinPx(available, nonChatFloorPx);
          entry.node.preferredWidth = Math.round(Math.max(NON_CHAT_FLOOR_PX,
            Math.min(entry.share * available, available - chatMin, 16000)));
        }
      }
      onCommitted(op.layout);
      void window.electronAPI.layout.set(op.layout).catch(() => undefined);
    } catch {
      // IPC 不可用 —— 放弃本次持久化,界面维持树值
    }
  };

  /**
   * 一侧能让出的份额余量 = min(可让像素余量, 账本地板余量),两条都不能越:
   * - **可让像素余量** 该面板当前宽 − 面板最小宽。**量得到实测宽就以实测为准** ——
   *   账面(share × avail)两头都会错:面板被 CSS 收成 0 宽(折叠态)或被 min-width
   *   顶住时账面**高估**;弹性 chat 吸收了折叠邻居(如收起的右侧栏)让出的地方时,
   *   那份空间记在邻居账上、画面却归了 chat,账面又**低估** chat 能让的地方。
   *   (2026-07-31 Lizi 实测:右侧栏折叠成 0 宽时拖别的面板变大,chat 到一半就卡 ——
   *   旧实现取 min(账面, 实测) 用了低估的账面,把 chat 真实可让空间压没了。)
   *   量不到实测(jsdom / 元素未挂载)才回退,并对回退值保留 min(账面, 回退) 下限
   *   ——历史行为,避免无实测时凭账面高估空拖一段。
   * - **地板余量** (树份额 − 0.05) / scale:transferSplitFraction 对让某一侧跌破
   *   0.05 的转移整单拒绝 —— 实时拖动必须同受此限,否则松手写树失败、整段位移
   *   作废,界面弹回原宽(2026-07-29 Lizi 实测右栏拖到最大就回弹的根因:树里
   *   躺着一条已卸载插件的残留份额,聊天区吸收了它的地方,账面却还记在它头上)。
   */
  const sideRoomShare = (
    entry: SplitChildEntry,
    available: number,
    fallbackPx: number | null,
  ): number => {
    if (!(available > 0)) return 0; // 可用宽异常:不给余量,免得 0/0 产出 NaN 份额
    const minPx = containsChat(entry.node)
      ? effectiveChatMinPx(available, nonChatFloorPx)
      : paneMinPx(entry.node);
    const ledgerPx = entry.share * available;
    const measured = measuredPanePx(entry.node);
    // 实测可信直接用;量不到才回退账面/兜底,并保留 min 下限(与历史一致,不扰动)。
    const basisPx = measured ?? Math.min(ledgerPx, fallbackPx ?? ledgerPx);
    const pxRoom = basisPx - minPx;
    const floorRoom = shareScale > 0 ? (entry.fraction - MIN_SPLIT_CHILD_FRACTION) / shareScale : 0;
    return Math.max(0, Math.min(pxRoom / available, floorRoom));
  };

  /**
   * 压缩 chat 方向的行程与接力计划:仅缝一侧是 chat 且**量得到可信实测宽**时启用
   * (jsdom 无布局引擎测量恒为 0；真实窄窗下实测可能 < 400px，仅将 <= 0 视为量不到)。
   * - 像素口径:实测宽 − effectiveChatMinPx(available, nonChatFloorPx) 是唯一产品下限
   *   (宽窗为 400px，窄窗随兄弟下限让步)；
   * - 账本口径不再被 chat 自己的 0.05 地板直接封顶,而是"可表达总额" = chat 地板
   *   余量 + 各折叠兄弟(实测宽 ≈ 0 却占着账)的地板余量;松手按同一来源序经
   *   transferSplitFractionRelay 接力写树,夹取值必可表达,不会整单被拒回弹。
   *   画面上 chat 吸收的折叠空间本就记在这些兄弟账上 —— 由它们出账,账本随拖动
   *   与画面重新对齐(2026-08-17 实测:chat 份额被拖到 0.05 顶死后,缝因两方转移
   *   够不着账本地板而彻底冻住,压不到 400px)。
   * 返回 null = 量不到可信实测,调用方回落旧口径 sideRoomShare(行为不变)。
   */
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
    const floorRoom = (entry: SplitChildEntry): number =>
      shareScale > 0 ? Math.max(0, (entry.fraction - MIN_SPLIT_CHILD_FRACTION) / shareScale) : 0;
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
    // The settle-time self-heal can still be pending when the user grabs the divider immediately
    // after a window resize. Align this gesture's baseline synchronously so a pane held up by the
    // CSS floor responds from the first pixel; persist only if the gesture actually moves.
    const alignedLayout = (preserveChatWidth ? alignExpandedPaneFractions(layout, available) : null)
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
    // 起拖只量一次(拖动期间界面静止,没有失效场景);chat 量不到时回落账本估值。
    // 行程余量与起拖基准同口径:原生缩放吸收后,树上的旧份额已不是画面上的份额。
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
      if (commitIt && lastD !== 0) commit(lastD, relay, dragBaseLayout ?? undefined);
      onLive(null);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    activeDragCancelRef.current = onCancel;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  };

  // 双击:两侧份额均分(把差值的一半转给少的一侧)—— 右栏旧"双击复位 50/50"
  // 在两块布局下的语义等价推广。在场份额口径:均分的是**画面上**这两块的宽度。
  // 压缩 chat 的方向同样走接力(计划即时按当前实测现算),且不得越过 chat 400px 下限。
  const onDoubleClick = () => {
    const measuredAvailable = availableWidthRootRef.current?.getBoundingClientRect().width ?? 0;
    const available =
      availableWidthHint && availableWidthHint > 0
        ? availableWidthHint
        : measuredAvailable > 0
          ? measuredAvailable
          : AVAILABLE_WIDTH_FALLBACK;
    const chatEntry = containsChat(left.node) ? left : containsChat(right.node) ? right : null;
    const plan = chatEntry
      ? chatShrinkPlan(chatEntry, chatEntry === left ? right : left, available)
      : null;
    const aligned = preserveChatWidth ? alignExpandedPaneFractions(layout, available) : null;
    const alignedEntries = aligned?.content.type === 'split'
      ? activeSplitLedger(aligned.content.children).entries : [];
    const leftShare = alignedEntries.find((entry) => entry.treeIndex === left.treeIndex)?.share ?? left.share;
    const rightShare = alignedEntries.find((entry) => entry.treeIndex === right.treeIndex)?.share ?? right.share;
    let d = (leftShare + rightShare) / 2 - leftShare;
    if (plan) {
      // 均分 delta 压缩 chat 侧时,夹取到接力计划的可压余量,防止越过 400px 下限。
      const compressingChat = chatEntry === left ? d < 0 : d > 0;
      if (compressingChat) {
        d = chatEntry === left ? Math.max(d, -plan.room) : Math.min(d, plan.room);
      }
    }
    commit(d, plan?.relay ?? null, aligned ?? undefined);
  };

  return (
    <div
      aria-hidden
      data-testid="layout-divider"
      className="layout-divider-v relative"
      // hover 高亮与左栏拖宽把手同款取色;该 token 是 HSL 三元组,必须 hsl() 包裹
      // (裸引用会产出非法 CSS 整条失效 → 透明,规则 16 点名的坑,实测踩过)。
      style={hover ? { background: 'hsl(var(--sidebar-action-icon))' } : undefined}
    >
      {/* 隐形抓握区:比 1px 缝宽,悬停变色提示可拖;no-drag 保证收到指针事件。 */}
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

/** 插件 grid 的横向分割线：拖动调高度，双击均分相邻两格。 */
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
    try {
      const current = window.electronAPI.layout.getStateSync().layout;
      const op =
        treeAmount > 0
          ? transferSplitFraction(current, splitId, bottom.treeIndex, top.treeIndex, treeAmount)
          : transferSplitFraction(current, splitId, top.treeIndex, bottom.treeIndex, -treeAmount);
      if (!op.applied) return;
      onCommitted(op.layout);
      void window.electronAPI.layout.set(op.layout).catch(() => undefined);
    } catch {
      // IPC 不可用时放弃本次持久化，广播/树值保持原状。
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
        shareScale > 0 ? (top.fraction - MIN_SPLIT_CHILD_FRACTION) / shareScale : 0,
      ),
    );
    const bottomRoom = Math.max(
      0,
      Math.min(
        startBottom - paneMinHeightPx(bottom.node) / available,
        shareScale > 0 ? (bottom.fraction - MIN_SPLIT_CHILD_FRACTION) / shareScale : 0,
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
      if (commitChange && lastDelta !== 0) commit(lastDelta);
      onLive(null);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    activeDragCancelRef.current = onCancel;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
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
  /**
   * 内容区被全屏路由接管中(如设置页):只渲染 chat-main(接管方的宿主),
   * 其余面板连同分割线全部不渲染;布局树数据不动,退出接管即原样恢复。
   * 右栏在设置页的隐藏靠 bridge 置空,意识面板没有那层约定 —— 这是引擎级的
   * 统一开关(2026-07-08 Lizi 实测:设置页右缘冒出意识面板)。
   */
  suppressNonChatPanels?: boolean;
  /** right-tabs 可保留挂载但不占宽度；窗口左边缘应归其后第一个实际在场的面板。 */
  rightTabsCollapsed?: boolean;
  /** Wait for the initial route/session restoration before observing open transitions. */
  sidebarExpansionReady?: boolean;
  /** Called when the window narrows below chat-min + right-tabs-min so the host cleanly collapses right-tabs instead of crushing it. */
  onRightTabsAutoCollapse?: () => void;
}

export function LayoutRoot({
  onInstalledGhostsChange,
  suppressNonChatPanels = false,
  rightTabsCollapsed = false,
  sidebarExpansionReady = true,
  onRightTabsAutoCollapse,
}: LayoutRootProps = {}): ReactNode {
  // 幂等注册内置面板 —— 放组件体而非模块副作用:HMR / 测试 reset 后再渲染也能自愈。
  registerBuiltinPanels();
  // 已装意识的面板首帧前同步注册:与内置面板同帧就位;未装意识的存档残留
  // pane 按"未安装意识"隐藏,树数据保留以便重新安装时原位恢复。
  ensureGhostPanelsRegistered();
  // dev-only:挂 window.__cindyLayout 调试入口(swap/reset/removePane)。
  installLayoutDevTools();
  // dev-only:挂 window.__cindyGhosts 调试入口(list/install/uninstall,QA 通道)。
  installGhostDevTools();

  // 装/卸广播 → 注册表对齐 + 重渲(卸下不动布局树,靠这里让引擎重过滤在场面板)。
  useGhostPanelsSync(onInstalledGhostsChange);
  // 注册表版本:页签组 pane 的 kind 随「组里有没有页签」动态注册 / 注销,引擎按它
  // 重过滤在场面板(插件装卸也经注册表,统一走这一个信号)。
  const ghostSyncVersion = useSyncExternalStore(subscribePanelRegistry, getPanelRegistryVersion);

  // 首帧同步读取(sendSync):布局在第一帧就位,不出现默认布局闪现。
  const [layout, setLayout] = useState<Layout>(
    () => window.electronAPI.layout.getStateSync().layout,
  );
  useEffect(() => window.electronAPI.layout.onChanged(({ layout: next }) => setLayout(next)), []);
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
  // 计入每个展开中非 chat 根级兄弟的最小宽及邻接 1px 分割线，供窄窗下 --layout-chat-min 与拖缝共用。
  const activeNonChatFloorPx = activeNonChatEntries.reduce(
    (sum, entry) => sum + paneMinPx(entry.node) + 1,
    0,
  );
  const lastExpansionEntry = expansionEntries.at(-1);
  const expandsRight = lastExpansionEntry?.node.type === 'pane' &&
    lastExpansionEntry.node.panelKind === 'right-tabs';
  const skipNextNativeCollapseRef = useRef(false);
  const sidebarPresentation = useSidebarPresentation(
    layoutRootRef,
    rightTabsCollapsed || suppressNonChatPanels,
    sidebarExpansionReady && expandsRight,
    () => sidebarExpansionWidth(layoutRootRef.current?.getBoundingClientRect().width ?? 0,
      expansionEntries.filter((entry) => !containsChat(entry.node)).map((entry) => ({
        share: entry.share, min: paneMinPx(entry.node),
        sidebar: entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs',
        preferredWidth: entry.node.type === 'pane' ? entry.node.preferredWidth : undefined,
      }))),
    skipNextNativeCollapseRef,
  );
  const rememberSidebarWidth = useRef<() => void>(() => undefined);
  rememberSidebarWidth.current = () => {
    if (!sidebarExpansionReady || !expandsRight || rightTabsCollapsed || suppressNonChatPanels ||
        sidebarPresentation.frozenWidth !== undefined) return;
    const root = layoutRootRef.current;
    const width = root?.querySelector<HTMLElement>('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0;
    const chat = root?.querySelector<HTMLElement>('[data-panel-drag-root="chat-main"]');
    // 刻意保留 CHAT_MIN_PX(400px) 门控：窄副窗把聊天区压到 400px 以下时，不把窄窗下的
    // 右栏宽度写回多窗口共享的全局 preferredWidth。
    if (!root || !chat || chat.getBoundingClientRect().width < CHAT_MIN_PX ||
        width < NON_CHAT_FLOOR_PX || width > 16000) return;
    const latest = window.electronAPI.layout.getStateSync().layout;
    const next = alignExpandedPaneFractions(latest, root.getBoundingClientRect().width) ?? structuredClone(latest);
    if (next.content.type !== 'split') return;
    const pane = next.content.children.find((entry) => entry.node.type === 'pane' && entry.node.panelKind === 'right-tabs')?.node;
    if (pane?.type !== 'pane' || pane.preferredWidth === Math.round(width)) return;
    pane.preferredWidth = Math.round(width);
    setLayout(next);
    void window.electronAPI.layout.set(next).catch(() => undefined);
  };
  useEffect(() => {
    let frame: number | null = null;
    const unsubscribe = window.electronAPI.onSidebarWindowUserResize?.(() => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { frame = null; rememberSidebarWidth.current(); });
    });
    return () => { unsubscribe?.(); if (frame !== null) cancelAnimationFrame(frame); };
  }, []);
  const rootStyle = {
    containerType: 'inline-size',
    '--layout-chat-min':
      activeNonChatFloorPx > 0
        ? `min(${CHAT_MIN_PX}px, max(0px, calc(100cqw - ${activeNonChatFloorPx}px)))`
        : `min(${CHAT_MIN_PX}px, 100cqw)`,
    ...(sidebarPresentation.frozenWidth === undefined ? {} : {
      flex: 'none', width: sidebarPresentation.frozenWidth,
    }),
  } as CSSProperties;

  // CSS clamp 负责 live resize 的即时画面；这里不发布连续宽度 state，只在内容区
  // 停稳后检查一次份额账本。确实有非 chat 面板被 120px floor 托起时才写 React/IPC，
  // 让下一次分割线起拖从眼前宽度开始，不出现“空拖一段再跳大”。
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

  // 撑满态(panelMaximize.tsx):会话级视图态,树账本不动。同 kind 再点还原。
  const [maximizedKind, setMaximizedKind] = useState<string | null>(null);

  // 窗口本身拉窄到连「聊天最小宽(400) + 右栏可读宽(280)」都放不下时，自动收起右栏而非挤成窄条；
  // 只响应 window.innerWidth 主动缩窄，展开左侧边栏不误收右栏，也不在用户窄窗手动点开瞬间弹回。
  const autoCollapseCbRef = useRef(onRightTabsAutoCollapse);
  autoCollapseCbRef.current = onRightTabsAutoCollapse;
  useEffect(() => {
    const root = layoutRootRef.current;
    if (
      !root ||
      !onRightTabsAutoCollapse ||
      rightTabsCollapsed ||
      suppressNonChatPanels ||
      maximizedKind !== null ||
      sidebarPresentation.frozenWidth !== undefined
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
        skipNextNativeCollapseRef.current = true;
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
    sidebarPresentation.frozenWidth,
    suppressNonChatPanels,
  ]);
  const maximizeCtx = useMemo<PanelMaximizeState>(
    () => ({
      maximizedKind,
      toggle: (kind) => setMaximizedKind((cur) => (cur === kind ? null : kind)),
    }),
    [maximizedKind],
  );

  // 分割线拖动中的瞬时**在场份额**覆盖(paneId → share);面板宽度实时跟手,
  // 松手清空回落树值 —— 拖动全程不写 IPC。
  const [liveFractions, setLiveFractions] = useState<Record<string, number> | null>(null);
  const availableWidthHint = useContentAvailableWidth();
  // eslint 会说 ghostSyncVersion 没被直接读——它是 computeRootWidths 里
  // isPanelKindVisible 的隐式数据源(模块级注册表),必须进 deps 才能感知装卸。
  const widthAnchor = useRef<{ layout: Layout; expansion: number; width: number } | null>(null);
  const expandedWidth = sidebarPresentation.expandedWidth;
  if (expandedWidth === undefined) widthAnchor.current = null;
  else if (widthAnchor.current?.expansion !== expandedWidth) {
    widthAnchor.current = { layout, expansion: expandedWidth, width: expandedWidth };
  } else if (widthAnchor.current.layout !== layout) {
    widthAnchor.current = { layout, expansion: expandedWidth,
      width: layoutRootRef.current?.getBoundingClientRect().width || expandedWidth };
  }
  const anchoredWidth = widthAnchor.current?.width;
  const rootWidths = useMemo(
    () => computeRootWidths(layout, liveFractions,
      liveFractions ? undefined : anchoredWidth),
    [layout, liveFractions, ghostSyncVersion, anchoredWidth],
  );

  // 撑满目标失效自动还原:面板被卸下/停用(kind 注销)、抽离进独立窗口或
  // pane 离开树时清态,免得下次回来以陈年撑满态惊回。接管态(设置页)只是
  // 暂不渲染,不清 —— 退出接管原样恢复。
  useEffect(() => {
    if (maximizedKind === null || suppressNonChatPanels) return;
    const present =
      containsPanelKind(layout.content, maximizedKind) && isPanelKindVisible(maximizedKind);
    if (!present) setMaximizedKind(null);
  }, [layout, ghostSyncVersion, maximizedKind, suppressNonChatPanels]);

  const content = layout.content;
  let body: ReactNode;
  if (content.type === 'split') {
    // root split 扁平化(见文件头注释):children(含交互式分割线)直接作为父 row
    // 容器的 flex 子项。接管态只留 chat-main(见 LayoutRootProps)。
    const ledger = activeSplitLedger(content.children);
    const visible = ledger.entries.filter((e) => !suppressNonChatPanels || containsChat(e.node));
    // 停放项原位保持挂载(0 宽、aria-hidden);接管态(设置页)不渲染它们。
    const rendered = suppressNonChatPanels ? visible : ledger.mounted;
    const leftmostIndex = visible.findIndex(
      ({ node }) => !(rightTabsCollapsed && node.type === 'pane' && node.panelKind === 'right-tabs'),
    );
    // 撑满态:目标 pane 独占一行(自身经 PanelMaximizeContext 切成 flex-1),
    // 兄弟收成 0 宽裁切 —— 保持挂载不动 display:webview 卸载丢 webContents,
    // display:none 对 webview 也不友好;分割线整组不画。树账本(fraction/顺序)
    // 一字不动,还原即回原样 —— 不触碰布局树结构不变量(chat-main 仍在树中,
    // 与 RSB maximize 隐藏主区同档的视图态先例)。
    const maximizedEntry =
      maximizedKind === null
        ? undefined
        : visible.find((entry) => containsPanelKind(entry.node, maximizedKind));
    if (maximizedEntry) {
      body = (
        <>
          {rendered.map((entry) =>
            entry === maximizedEntry ? (
              <div key={entry.node.id} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                <NodeView
                  node={entry.node}
                  liveFractions={liveFractions}
                  maximizedKind={maximizedKind}
                  onLive={setLiveFractions}
                  onCommitted={setLayout}
                />
              </div>
            ) : (
              <div key={entry.node.id} aria-hidden className="flex w-0 flex-none overflow-hidden">
                <NodeView
                  node={entry.node}
                  atWindowLeft={false}
                  liveFractions={liveFractions}
                  maximizedKind={maximizedKind}
                  onLive={setLiveFractions}
                  onCommitted={setLayout}
                />
              </div>
            ),
          )}
        </>
      );
      return (
        <PanelMaximizeContext.Provider value={maximizeCtx}>
          <PaneWidthProvider value={rootWidths.panelWidths}>
            <div
              ref={layoutRootRef}
              data-testid="layout-root-content"
              className="flex min-w-0 flex-1 overflow-hidden"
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
    const items: ReactNode[] = [];
    let prev: SplitChildEntry | null = null;
    let activeIndex = -1;
    rendered.forEach((entry) => {
      if (!entry.parked) activeIndex += 1;
      const i = entry.parked ? -1 : activeIndex;
      if (entry.parked) {
        // 停放:原位 0 宽保持挂载,不画分割线;容器与解除停放后的容器同 key 同类型。
        items.push(
          <div
            key={entry.node.id}
            data-layout-root-child-id={entry.node.id}
            aria-hidden
            inert
            className="flex h-full min-h-0 w-0 min-w-0 flex-none overflow-hidden"
          >
            <NodeView
              node={entry.node}
              atWindowLeft={false}
              liveFractions={liveFractions}
              maximizedKind={null}
              onLive={setLiveFractions}
              onCommitted={setLayout}
            />
          </div>,
        );
        return;
      }
      if (prev !== null) {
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
              preserveChatWidth={anchoredWidth !== undefined || expansionEntries.some(
                ({ node }) => node.type === 'pane' && node.preferredWidth !== undefined,
              )}
              nonChatFloorPx={activeNonChatFloorPx}
              onLive={setLiveFractions}
              onCommitted={setLayout}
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
      if (entry.node.type === 'split' && content.direction === 'row') {
        // 聊天列(chat-main + 上下页签组)是根横排里唯一的弹性区域:flex-1 吸收剩余
        // 宽,与聊天区单独在根里时同一口径;其它嵌套分割按份额给像素宽并允许窄窗温和收缩。
        const elastic = containsChat(entry.node);
        items.push(
          <div
            key={entry.node.id}
            data-layout-root-child-id={entry.node.id}
            className={
              elastic
                ? 'flex h-full min-h-0 min-w-[var(--layout-chat-min,min(400px,100%))] flex-1 overflow-hidden'
                : 'flex h-full min-h-0 min-w-0 shrink overflow-hidden'
            }
            style={elastic ? undefined : { width: rootWidths.splitWidths[entry.node.id] }}
          >
            <NodeView
              node={entry.node}
              fillPane
              atWindowLeft={i === leftmostIndex}
              liveFractions={liveFractions}
              maximizedKind={null}
              chatOnly={suppressNonChatPanels}
              onLive={setLiveFractions}
              onCommitted={setLayout}
            />
          </div>,
        );
      } else if (isParkablePaneNode(entry.node)) {
        // 可停放的 pane 恒带容器(display: contents 不影响布局),停放时同一个容器收成 0 宽,
        // 子树不换父、不重挂载。
        items.push(
          <div key={entry.node.id} data-layout-root-child-id={entry.node.id} className="contents">
            <NodeView
              node={entry.node}
              atWindowLeft={i === leftmostIndex}
              liveFractions={liveFractions}
              maximizedKind={null}
              onLive={setLiveFractions}
              onCommitted={setLayout}
            />
          </div>,
        );
      } else {
        items.push(
          <NodeView
            key={entry.node.id}
            node={entry.node}
            atWindowLeft={i === leftmostIndex}
            liveFractions={liveFractions}
            maximizedKind={null}
            onLive={setLiveFractions}
            onCommitted={setLayout}
          />,
        );
      }
      prev = entry;
    });
    body = <>{items}</>;
  } else {
    body = (
      <NodeView
        node={content}
        liveFractions={liveFractions}
        maximizedKind={maximizedKind}
        onLive={setLiveFractions}
        onCommitted={setLayout}
      />
    );
  }
  return (
    <PanelMaximizeContext.Provider value={maximizeCtx}>
      <PaneWidthProvider value={rootWidths.panelWidths}>
        <div
          ref={layoutRootRef}
          data-testid="layout-root-content"
          className="flex min-w-0 flex-1 overflow-hidden"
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
