export const LAYOUT_SCHEMA_VERSION = 1 as const;

export const MAX_TREE_DEPTH = 8;

const MAX_PANEL_KIND_LENGTH = 128;

export const MIN_SPLIT_CHILD_FRACTION = 0.05;

const FRACTION_TOLERANCE = 1e-9;

export const BUILTIN_PANEL_KINDS = ['session-list', 'chat-main', 'right-tabs'] as const;
export type BuiltinPanelKind = (typeof BUILTIN_PANEL_KINDS)[number];

export type PanelKind = BuiltinPanelKind | (string & {});

export type PaneNode = {
  type: 'pane';
  id: string;
  panelKind: PanelKind;
  collapsed?: boolean;
  minWidth?: number;
  preferredWidth?: number;
};

export type SplitNode = {
  type: 'split';
  id: string;
  direction: 'row' | 'column';
  children: { fraction: number; node: LayoutNode }[];
};

export type LayoutNode = PaneNode | SplitNode;

export type FloatPanel = {
  id: string;
  panelKind: PanelKind;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Layout = {
  schemaVersion: typeof LAYOUT_SCHEMA_VERSION;
  sidebar: PaneNode & { edge: 'left' };
  content: LayoutNode;
  float: FloatPanel[];
};

export type ValidateResult = { ok: true } | { ok: false; reason: string };

export type CoerceResult = { layout: Layout; fallback: boolean; reason?: string };

export type LayoutOpResult = { layout: Layout; applied: boolean; reason?: string };

export function createDefaultLayout(): Layout {
  return {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    sidebar: { type: 'pane', id: 'sessions', panelKind: 'session-list', edge: 'left' },
    content: {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        {
          fraction: 0.5,
          node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 },
        },
        { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
      ],
    },
    float: [],
  };
}

export function isPaneNode(node: LayoutNode): node is PaneNode {
  return node.type === 'pane';
}

export function isSplitNode(node: LayoutNode): node is SplitNode {
  return node.type === 'split';
}

function walkContentPanes(node: LayoutNode, out: PaneNode[]): void {
  if (node.type === 'pane') {
    out.push(node);
    return;
  }
  for (const child of node.children) walkContentPanes(child.node, out);
}

export function walkPanes(layout: Layout): PaneNode[] {
  const out: PaneNode[] = [layout.sidebar];
  walkContentPanes(layout.content, out);
  for (const f of layout.float) out.push({ type: 'pane', id: f.id, panelKind: f.panelKind });
  return out;
}

export function findPaneById(layout: Layout, paneId: string): PaneNode | null {
  return walkPanes(layout).find((p) => p.id === paneId) ?? null;
}

export function countPanelKind(layout: Layout, kind: PanelKind): number {
  return walkPanes(layout).filter((p) => p.panelKind === kind).length;
}

export interface SplitChildRef {
  splitId: string;
  childIndex: number;
  fraction: number;
}

function findSplitChildByKindIn(node: LayoutNode, kind: PanelKind): SplitChildRef | null {
  if (node.type !== 'split') return null;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.node.type === 'pane' && child.node.panelKind === kind) {
      return { splitId: node.id, childIndex: i, fraction: child.fraction };
    }
    const nested = findSplitChildByKindIn(child.node, kind);
    if (nested) return nested;
  }
  return null;
}

export function findSplitChildByPanelKind(layout: Layout, kind: PanelKind): SplitChildRef | null {
  return findSplitChildByKindIn(layout.content, kind);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128;
}

function isValidPanelKind(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_PANEL_KIND_LENGTH;
}

function validateNodeShape(
  node: unknown,
  depth: number,
  ids: Set<string>,
  panes: PaneNode[],
): ValidateResult {
  if (depth > MAX_TREE_DEPTH) return { ok: false, reason: `tree deeper than ${MAX_TREE_DEPTH}` };
  if (!isRecord(node)) return { ok: false, reason: 'node is not an object' };

  if (!isValidId(node.id)) return { ok: false, reason: 'node id invalid' };
  if (ids.has(node.id)) return { ok: false, reason: `duplicate node id: ${node.id}` };
  ids.add(node.id);

  if (node.type === 'pane') {
    if (!isValidPanelKind(node.panelKind)) return { ok: false, reason: 'panelKind invalid' };
    if (node.collapsed !== undefined && typeof node.collapsed !== 'boolean') {
      return { ok: false, reason: 'collapsed must be boolean' };
    }
    if (
      node.minWidth !== undefined &&
      !(Number.isFinite(node.minWidth) && (node.minWidth as number) > 0)
    ) {
      return { ok: false, reason: 'minWidth must be a positive finite number' };
    }
    if (node.preferredWidth !== undefined &&
        !(Number.isFinite(node.preferredWidth) && (node.preferredWidth as number) >= 120 &&
          (node.preferredWidth as number) <= 16000)) {
      return { ok: false, reason: 'preferredWidth must be between 120 and 16000' };
    }
    panes.push(node as unknown as PaneNode);
    return { ok: true };
  }

  if (node.type === 'split') {
    if (node.direction !== 'row' && node.direction !== 'column') {
      return { ok: false, reason: 'split direction invalid' };
    }
    if (!Array.isArray(node.children) || node.children.length < 2) {
      return { ok: false, reason: 'split needs at least 2 children' };
    }
    let fractionSum = 0;
    for (const child of node.children) {
      if (!isRecord(child)) return { ok: false, reason: 'split child is not an object' };
      if (!(Number.isFinite(child.fraction) && (child.fraction as number) > 0)) {
        return { ok: false, reason: 'child fraction must be a positive finite number' };
      }
      fractionSum += child.fraction as number;
      const r = validateNodeShape(child.node, depth + 1, ids, panes);
      if (!r.ok) return r;
    }
    if (Math.abs(fractionSum - 1) > 0.01) {
      return { ok: false, reason: `split fractions must sum to ~1, got ${fractionSum}` };
    }
    return { ok: true };
  }

  return { ok: false, reason: `unknown node type: ${String((node as { type?: unknown }).type)}` };
}

export function validateLayout(input: Layout): ValidateResult {
  if (!isRecord(input)) return { ok: false, reason: 'layout is not an object' };
  if (input.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    return { ok: false, reason: `schemaVersion must be ${LAYOUT_SCHEMA_VERSION}` };
  }
  if (!Array.isArray(input.float) || input.float.length !== 0) {
    return { ok: false, reason: 'float must be an empty array in v1' };
  }

  const sidebar = input.sidebar as unknown;
  if (!isRecord(sidebar) || sidebar.type !== 'pane')
    return { ok: false, reason: 'sidebar must be a pane' };
  if (sidebar.panelKind !== 'session-list')
    return { ok: false, reason: 'sidebar must be session-list' };
  if (sidebar.edge !== 'left') return { ok: false, reason: "sidebar edge must be 'left' in v1" };
  if (!isValidId(sidebar.id)) return { ok: false, reason: 'sidebar id invalid' };

  const ids = new Set<string>([sidebar.id as string]);
  const contentPanes: PaneNode[] = [];
  const shape = validateNodeShape(input.content, 1, ids, contentPanes);
  if (!shape.ok) return shape;

  const chatMains = contentPanes.filter((p) => p.panelKind === 'chat-main');
  if (chatMains.length !== 1) {
    return {
      ok: false,
      reason: `content must contain exactly one chat-main (got ${chatMains.length})`,
    };
  }
  if (chatMains[0].collapsed === true)
    return { ok: false, reason: 'chat-main must not be collapsed' };
  if (contentPanes.some((p) => p.panelKind === 'session-list')) {
    return { ok: false, reason: 'session-list must stay outside the content tree' };
  }
  return { ok: true };
}

export function coerceLayout(raw: unknown): CoerceResult {
  if (!isRecord(raw)) {
    return { layout: createDefaultLayout(), fallback: true, reason: 'not an object' };
  }
  let cloned: Layout;
  try {
    cloned = structuredClone(raw) as Layout;
  } catch {
    return { layout: createDefaultLayout(), fallback: true, reason: 'not cloneable' };
  }
  const v = validateLayout(cloned);
  if (!v.ok) return { layout: createDefaultLayout(), fallback: true, reason: v.reason };
  return { layout: cloned, fallback: false };
}

function finishOp(original: Layout, mutated: Layout, reason: string): LayoutOpResult {
  const v = validateLayout(mutated);
  if (!v.ok) return { layout: original, applied: false, reason: `${reason}: ${v.reason}` };
  return { layout: mutated, applied: true };
}

export function setPaneCollapsed(
  layout: Layout,
  paneId: string,
  collapsed: boolean,
): LayoutOpResult {
  if (!findPaneById(layout, paneId)) {
    return { layout, applied: false, reason: `pane not found: ${paneId}` };
  }
  const next = structuredClone(layout);
  for (const pane of walkPanes(next)) {
    if (pane.id === paneId) pane.collapsed = collapsed;
  }
  return finishOp(layout, next, 'setPaneCollapsed rejected');
}

export function setSplitChildFraction(
  layout: Layout,
  splitId: string,
  childIndex: number,
  fraction: number,
): LayoutOpResult {
  if (!(Number.isFinite(fraction) && fraction > 0 && fraction < 1)) {
    return { layout, applied: false, reason: 'fraction must be between 0 and 1 (exclusive)' };
  }
  if (!Number.isInteger(childIndex)) {
    return { layout, applied: false, reason: `child index must be an integer: ${childIndex}` };
  }
  const next = structuredClone(layout);
  const split = findSplitById(next.content, splitId);
  if (!split) return { layout, applied: false, reason: `split not found: ${splitId}` };
  if (childIndex < 0 || childIndex >= split.children.length) {
    return { layout, applied: false, reason: `child index out of range: ${childIndex}` };
  }
  const siblings = split.children;
  const siblingSum = siblings.reduce((acc, c, i) => acc + (i === childIndex ? 0 : c.fraction), 0);
  siblings[childIndex].fraction = fraction;
  const remainder = 1 - fraction;
  for (let i = 0; i < siblings.length; i++) {
    if (i === childIndex) continue;
    siblings[i].fraction =
      siblingSum > 0
        ? (siblings[i].fraction / siblingSum) * remainder
        : remainder / (siblings.length - 1);
  }
  normalizeSplitFractions(split);
  return finishOp(layout, next, 'setSplitChildFraction rejected');
}

export function insertRootSplitPane(
  layout: Layout,
  pane: { id: string; panelKind: PanelKind; minWidth?: number },
  opts: { index?: number; fraction?: number } = {},
): LayoutOpResult {
  if (layout.content.type !== 'split') {
    return { layout, applied: false, reason: 'content is not a split' };
  }
  const fraction = Math.min(0.8, Math.max(MIN_SPLIT_CHILD_FRACTION, opts.fraction ?? 0.2));
  const next = structuredClone(layout);
  const split = next.content as SplitNode;
  const index = Math.min(split.children.length, Math.max(0, opts.index ?? split.children.length));
  for (const child of split.children) child.fraction *= 1 - fraction;
  const node: PaneNode = { type: 'pane', id: pane.id, panelKind: pane.panelKind };
  if (pane.minWidth !== undefined) node.minWidth = pane.minWidth;
  split.children.splice(index, 0, { fraction, node });
  normalizeSplitFractions(split);
  return finishOp(layout, next, 'insertRootSplitPane rejected');
}

export function removeRootSplitPaneByKind(layout: Layout, kind: PanelKind): LayoutOpResult {
  if (layout.content.type !== 'split') {
    return { layout, applied: false, reason: 'content is not a split' };
  }
  const idx = layout.content.children.findIndex(
    (c) => c.node.type === 'pane' && c.node.panelKind === kind,
  );
  if (idx < 0) return { layout, applied: false, reason: `pane kind not found: ${kind}` };
  if (layout.content.children.length <= 2) {
    return { layout, applied: false, reason: 'root split needs at least 2 children' };
  }
  const next = structuredClone(layout);
  const split = next.content as SplitNode;
  split.children.splice(idx, 1);
  normalizeSplitFractions(split);
  return finishOp(layout, next, 'removeRootSplitPaneByKind rejected');
}

export function swapRootSplitChildrenByKind(
  layout: Layout,
  kindA: PanelKind,
  kindB: PanelKind,
): LayoutOpResult {
  if (layout.content.type !== 'split') {
    return { layout, applied: false, reason: 'content is not a split' };
  }
  const a = rootChildIndexContainingKind(layout, kindA);
  const b = rootChildIndexContainingKind(layout, kindB);
  if (a < 0 || b < 0)
    return { layout, applied: false, reason: `pane kind not found: ${a < 0 ? kindA : kindB}` };
  if (a === b) return { layout, applied: false, reason: 'cannot swap within the same root child' };
  const next = structuredClone(layout);
  const split = next.content as SplitNode;
  [split.children[a], split.children[b]] = [split.children[b], split.children[a]];
  return finishOp(layout, next, 'swapRootSplitChildrenByKind rejected');
}

export const TAB_GROUP_IDS = ['left', 'right', 'top', 'bottom'] as const;
export type TabGroupId = (typeof TAB_GROUP_IDS)[number];

export const CHAT_COLUMN_SPLIT_ID = 'chat-column';

const TAB_GROUP_KIND_PREFIX = 'tab-group:';

export function isTabGroupId(value: unknown): value is TabGroupId {
  return typeof value === 'string' && (TAB_GROUP_IDS as readonly string[]).includes(value);
}

export function paneEdgeRelativeToChat(layout: Layout, kind: PanelKind): TabGroupId | null {
  const pathTo = (
    node: LayoutNode,
    target: PanelKind,
  ): { split: SplitNode; index: number }[] | null => {
    if (node.type === 'pane') return node.panelKind === target ? [] : null;
    for (let i = 0; i < node.children.length; i++) {
      const rest = pathTo(node.children[i].node, target);
      if (rest) return [{ split: node, index: i }, ...rest];
    }
    return null;
  };
  const toPane = pathTo(layout.content, kind);
  const toChat = pathTo(layout.content, 'chat-main');
  if (!toPane || !toChat) return null;
  for (let depth = 0; depth < Math.min(toPane.length, toChat.length); depth++) {
    const a = toPane[depth];
    const b = toChat[depth];
    if (a.index === b.index) continue;
    const before = a.index < b.index;
    if (a.split.direction === 'row') return before ? 'left' : 'right';
    return before ? 'top' : 'bottom';
  }
  return null;
}

export function tabGroupPanelKind(groupId: TabGroupId): PanelKind {
  return groupId === 'right' ? 'right-tabs' : `${TAB_GROUP_KIND_PREFIX}${groupId}`;
}

export function tabGroupIdFromPanelKind(kind: PanelKind): TabGroupId | null {
  if (kind === 'right-tabs') return 'right';
  if (!kind.startsWith(TAB_GROUP_KIND_PREFIX)) return null;
  const id = kind.slice(TAB_GROUP_KIND_PREFIX.length);
  return isTabGroupId(id) && id !== 'right' ? id : null;
}

function rootChildIndexContainingKind(layout: Layout, kind: PanelKind): number {
  if (layout.content.type !== 'split' || layout.content.direction !== 'row') return -1;
  const contains = (node: LayoutNode): boolean => {
    if (node.type === 'pane') return node.panelKind === kind;
    return node.children.some((child) => contains(child.node));
  };
  return layout.content.children.findIndex((child) => contains(child.node));
}

const TAB_GROUP_SIDE_FRACTION = 0.25;
const TAB_GROUP_STACK_FRACTION = 0.35;

export function ensureTabGroupPane(layout: Layout, groupId: TabGroupId): LayoutOpResult {
  const kind = tabGroupPanelKind(groupId);
  if (findSplitChildByPanelKind(layout, kind)) {
    return { layout, applied: false, reason: `tab group already present: ${groupId}` };
  }
  if (layout.content.type !== 'split' || layout.content.direction !== 'row') {
    return { layout, applied: false, reason: 'content root must be a row split' };
  }
  const chatRootIndex = rootChildIndexContainingKind(layout, 'chat-main');
  if (chatRootIndex < 0) return { layout, applied: false, reason: 'chat-main not found' };
  const paneId = `tab-group-${groupId}`;

  if (groupId === 'left' || groupId === 'right') {
    return insertRootSplitPane(
      layout,
      { id: paneId, panelKind: kind },
      {
        index: groupId === 'left' ? chatRootIndex : chatRootIndex + 1,
        fraction: TAB_GROUP_SIDE_FRACTION,
      },
    );
  }

  const next = structuredClone(layout);
  const root = next.content as SplitNode;
  const rootChild = root.children[chatRootIndex];
  const pane: PaneNode = { type: 'pane', id: paneId, panelKind: kind };
  if (rootChild.node.type === 'pane') {
    const chat = rootChild.node;
    rootChild.node = {
      type: 'split',
      id: CHAT_COLUMN_SPLIT_ID,
      direction: 'column',
      children:
        groupId === 'top'
          ? [
              { fraction: TAB_GROUP_STACK_FRACTION, node: pane },
              { fraction: 1 - TAB_GROUP_STACK_FRACTION, node: chat },
            ]
          : [
              { fraction: 1 - TAB_GROUP_STACK_FRACTION, node: chat },
              { fraction: TAB_GROUP_STACK_FRACTION, node: pane },
            ],
    };
    return finishOp(layout, next, 'ensureTabGroupPane rejected');
  }
  const column = rootChild.node;
  if (column.direction !== 'column') {
    return { layout, applied: false, reason: 'chat container must be a column split' };
  }
  for (const child of column.children) child.fraction *= 1 - TAB_GROUP_STACK_FRACTION;
  column.children.splice(groupId === 'top' ? 0 : column.children.length, 0, {
    fraction: TAB_GROUP_STACK_FRACTION,
    node: pane,
  });
  normalizeSplitFractions(column);
  return finishOp(layout, next, 'ensureTabGroupPane rejected');
}

export function transferSplitFraction(
  layout: Layout,
  splitId: string,
  fromIndex: number,
  toIndex: number,
  amount: number,
  minFraction: number = MIN_SPLIT_CHILD_FRACTION,
): LayoutOpResult {
  if (!(Number.isFinite(amount) && amount !== 0)) {
    return { layout, applied: false, reason: 'amount must be a non-zero finite number' };
  }
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex === toIndex) {
    return { layout, applied: false, reason: 'invalid child indices' };
  }
  const next = structuredClone(layout);
  const split = findSplitById(next.content, splitId);
  if (!split) return { layout, applied: false, reason: `split not found: ${splitId}` };
  if (
    fromIndex < 0 ||
    fromIndex >= split.children.length ||
    toIndex < 0 ||
    toIndex >= split.children.length
  ) {
    return { layout, applied: false, reason: 'child index out of range' };
  }
  const from = split.children[fromIndex];
  const to = split.children[toIndex];
  const floor = splitFractionFloor(minFraction);
  const shrunk = amount > 0 ? from.fraction - amount : to.fraction + amount;
  if (shrunk < floor) {
    return {
      layout,
      applied: false,
      reason: `transfer would shrink a child below ${floor}`,
    };
  }
  from.fraction -= amount;
  to.fraction += amount;
  normalizeSplitFractions(split);
  return finishOp(layout, next, 'transferSplitFraction rejected');
}

export function transferSplitFractionRelay(
  layout: Layout,
  splitId: string,
  sources: number[],
  toIndex: number,
  amount: number,
  minFraction: number = MIN_SPLIT_CHILD_FRACTION,
): LayoutOpResult {
  if (!(Number.isFinite(amount) && amount > 0)) {
    return { layout, applied: false, reason: 'amount must be a positive finite number' };
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    return { layout, applied: false, reason: 'sources must be a non-empty array' };
  }
  if (!Number.isInteger(toIndex)) {
    return { layout, applied: false, reason: `toIndex must be an integer: ${toIndex}` };
  }
  const seen = new Set<number>();
  for (const index of sources) {
    if (!Number.isInteger(index)) {
      return { layout, applied: false, reason: `source index must be an integer: ${index}` };
    }
    if (index === toIndex) {
      return { layout, applied: false, reason: 'toIndex must not appear in sources' };
    }
    if (seen.has(index)) {
      return { layout, applied: false, reason: `duplicate source index: ${index}` };
    }
    seen.add(index);
  }
  const next = structuredClone(layout);
  const split = findSplitById(next.content, splitId);
  if (!split) return { layout, applied: false, reason: `split not found: ${splitId}` };
  const bounds = split.children.length;
  if (toIndex < 0 || toIndex >= bounds || sources.some((index) => index < 0 || index >= bounds)) {
    return { layout, applied: false, reason: 'child index out of range' };
  }
  const floor = splitFractionFloor(minFraction);
  let remaining = amount;
  for (const index of sources) {
    if (remaining <= FRACTION_TOLERANCE) break;
    const child = split.children[index];
    const take = Math.min(remaining, child.fraction - floor);
    if (take <= 0) continue;
    child.fraction -= take;
    remaining -= take;
  }
  if (remaining > FRACTION_TOLERANCE) {
    return {
      layout,
      applied: false,
      reason: `sources cannot cover the transfer, short by ${remaining}`,
    };
  }
  split.children[toIndex].fraction += amount - remaining;
  normalizeSplitFractions(split);
  return finishOp(layout, next, 'transferSplitFractionRelay rejected');
}

function splitFractionFloor(minFraction: number): number {
  const usable = Number.isFinite(minFraction) && minFraction > 0 && minFraction <= 1
    ? minFraction
    : MIN_SPLIT_CHILD_FRACTION;
  return usable - FRACTION_TOLERANCE;
}

function findSplitById(node: LayoutNode, splitId: string): SplitNode | null {
  if (node.type !== 'split') return null;
  if (node.id === splitId) return node;
  for (const child of node.children) {
    const found = findSplitById(child.node, splitId);
    if (found) return found;
  }
  return null;
}

function normalizeSplitFractions(split: SplitNode): void {
  const sum = split.children.reduce((acc, c) => acc + c.fraction, 0);
  if (!(Number.isFinite(sum) && sum > 0)) return;
  for (const child of split.children) child.fraction = child.fraction / sum;
}
