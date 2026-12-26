import { compareDevicesByName } from '@cindy/maker-shared/device-list';
import type { StatusDevice, StatusEntry } from './statusModel';

export type GraphLeafKind = 'direct' | 'relay' | 'cut' | 'pending' | 'broken';

export interface GraphLeaf {
  device: StatusDevice;
  kind: GraphLeafKind;
}

export interface GraphWire {
  d: string;
  kind: GraphLeafKind;
}

export interface GraphLayout {
  height: number;
  rootY: number;
  relayX: number;
  relayY: number | null;
  wires: GraphWire[];
}

export interface GraphBoxes {
  root: number;
  relay: number;
}

export const GRAPH_WIDTH = 304;
export const GRAPH_LEAF_HEIGHT = 30;
export const GRAPH_RELAY_GAP = 24;
export const GRAPH_PADDING = 8;
export const GRAPH_MIN_BOXES: GraphBoxes = { root: 78, relay: 94 };

const LEAF_X = GRAPH_WIDTH - 4;
const TRUNK_SHARE = 0.44;
const KIND_ORDER: readonly GraphLeafKind[] = ['direct', 'relay', 'cut', 'pending', 'broken'];

const usesRelay = ({ kind }: GraphLeaf): boolean => kind === 'relay' || kind === 'cut';

function leafKind(device: StatusDevice, relayDown: boolean): GraphLeafKind {
  if (device.problem) return 'broken';
  const path = device.node?.path ?? 'pending';
  return relayDown && path === 'relay' ? 'cut' : path;
}

export function graphLeaves(entries: readonly StatusEntry[], relayDown: boolean): GraphLeaf[] {
  const leaves = entries
    .flatMap(({ device }): GraphLeaf[] =>
      device.online && device.node ? [{ device, kind: leafKind(device, relayDown) }] : [],
    )
    .sort((a, b) =>
      compareDevicesByName(
        { deviceId: a.device.id, name: a.device.title },
        { deviceId: b.device.id, name: b.device.title },
      ),
    );
  return KIND_ORDER.flatMap((kind) => leaves.filter((leaf) => leaf.kind === kind));
}

export function relayGapIndex(leaves: readonly GraphLeaf[]): number | null {
  const first = leaves.findIndex(usesRelay);
  return first > 0 ? first : null;
}

function curve(x1: number, y1: number, x2: number, y2: number): string {
  const middle = (x1 + x2) / 2;
  return `M${x1} ${y1}C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`;
}

export function layoutGraph(leaves: readonly GraphLeaf[], boxes: GraphBoxes = GRAPH_MIN_BOXES): GraphLayout {
  const gapIndex = relayGapIndex(leaves);
  const centers = leaves.map(
    (_, index) =>
      GRAPH_PADDING
      + (index + 0.5) * GRAPH_LEAF_HEIGHT
      + (gapIndex !== null && index >= gapIndex ? GRAPH_RELAY_GAP : 0),
  );
  const middleOf = (ys: readonly number[]) => (ys[0]! + ys.at(-1)!) / 2;
  const rootY = middleOf(centers);
  const relayed = centers.filter((_, index) => usesRelay(leaves[index]!));
  const relayY = relayed.length > 0 ? middleOf(relayed) : null;
  const trunkLength = Math.round((LEAF_X - boxes.root - boxes.relay) * TRUNK_SHARE);
  const relayX = boxes.root + trunkLength;
  const bend = trunkLength * 0.6;
  const wires = leaves.map((leaf, index): GraphWire => {
    const { kind } = leaf;
    const y = centers[index]!;
    if (kind === 'direct') return { kind, d: curve(boxes.root, rootY, LEAF_X, y) };
    if (usesRelay(leaf)) return { kind, d: curve(relayX + boxes.relay, relayY!, LEAF_X, y) };
    return { kind, d: `M${boxes.root} ${rootY}C${boxes.root + bend} ${rootY} ${boxes.root + bend / 2} ${y} ${LEAF_X} ${y}` };
  });
  const trunk = leaves.some(({ kind }) => kind === 'cut') ? 'broken' : 'relay';
  return {
    height: leaves.length * GRAPH_LEAF_HEIGHT + GRAPH_PADDING * 2 + (gapIndex === null ? 0 : GRAPH_RELAY_GAP),
    rootY,
    relayX,
    relayY,
    wires: relayY === null ? wires : [{ kind: trunk, d: curve(boxes.root, rootY, relayX, relayY) }, ...wires],
  };
}
