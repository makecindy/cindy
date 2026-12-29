import { describe, expect, it } from 'vitest';
import {
  graphLeaves,
  GRAPH_LEAF_HEIGHT,
  GRAPH_MIN_BOXES,
  GRAPH_PADDING,
  GRAPH_RELAY_GAP,
  GRAPH_WIDTH,
  layoutGraph,
  relayGapIndex,
} from '../graphLayout';
import { toEntry, type StatusDevice } from '../statusModel';
import { node, statusDevice, t } from './statusFixtures';

const entry = (id: string, path: 'direct' | 'relay' | null, overrides: Partial<StatusDevice> = {}) =>
  toEntry(statusDevice({ id, title: id, node: node({ path }), ...overrides }), t);
const kinds = (entries: Parameters<typeof graphLeaves>[0], relayDown = false) =>
  graphLeaves(entries, relayDown).map(({ device, kind }) => `${device.id}:${kind}`);
const endsAt = (d: string) => Number(d.split(' ').at(-1));

describe('devices in the connection graph', () => {
  const entries = [
    entry('z-relay', 'relay'),
    entry('waiting', null),
    entry('b-direct', 'direct'),
    entry('a-relay', 'relay'),
    entry('refused', 'direct', { problem: 'identity' }),
    entry('gone', null, { online: false }),
    entry('unknown', 'direct', { node: null }),
    entry('a-direct', 'direct'),
  ];

  it('shows online devices by how they are connected, then by name', () => {
    expect(kinds(entries)).toEqual([
      'a-direct:direct', 'b-direct:direct', 'a-relay:relay', 'z-relay:relay', 'waiting:pending', 'refused:broken',
    ]);
  });

  it('cuts only the relayed ones when the relay is down', () => {
    expect(kinds(entries, true)).toEqual([
      'a-direct:direct', 'b-direct:direct', 'a-relay:cut', 'z-relay:cut', 'waiting:pending', 'refused:broken',
    ]);
  });
});

describe('layout of the connection graph', () => {
  it('needs no relay when every device is direct', () => {
    const leaves = graphLeaves([entry('a', 'direct'), entry('b', 'direct')], false);
    const layout = layoutGraph(leaves);
    expect(relayGapIndex(leaves)).toBeNull();
    expect(layout).toMatchObject({ relayY: null, height: 2 * GRAPH_LEAF_HEIGHT + 2 * GRAPH_PADDING });
    expect(layout.wires.map(({ kind }) => kind)).toEqual(['direct', 'direct']);
    expect(layout.rootY).toBe(layout.height / 2);
  });

  it('leads every relayed device through the relay and every wire to its own row', () => {
    const leaves = graphLeaves([entry('a', 'direct'), entry('b', 'relay'), entry('c', 'relay')], false);
    const layout = layoutGraph(leaves);
    const [trunk, ...wires] = layout.wires;
    expect(relayGapIndex(leaves)).toBe(1);
    expect(trunk?.kind).toBe('relay');
    expect(endsAt(trunk!.d)).toBe(layout.relayY);
    const rows = [0, 1, 2].map((index) => GRAPH_PADDING + (index + 0.5) * GRAPH_LEAF_HEIGHT + (index > 0 ? GRAPH_RELAY_GAP : 0));
    expect(wires.map(({ d }) => endsAt(d))).toEqual(rows);
    expect(layout.height).toBe(3 * GRAPH_LEAF_HEIGHT + 2 * GRAPH_PADDING + GRAPH_RELAY_GAP);
  });

  it('breaks the line to the relay when the relay is down', () => {
    const layout = layoutGraph(graphLeaves([entry('a', 'relay')], true));
    expect(layout.wires.map(({ kind }) => kind)).toEqual(['broken', 'cut']);
  });

  it('moves the relay aside for longer names but never past the devices', () => {
    const leaves = graphLeaves([entry('a', 'relay')], false);
    const wide = { root: 120, relay: 130 };
    const narrow = layoutGraph(leaves);
    const layout = layoutGraph(leaves, wide);
    expect(narrow.relayX).toBeGreaterThan(GRAPH_MIN_BOXES.root);
    expect(layout.relayX).toBeGreaterThan(wide.root);
    expect(layout.relayX + wide.relay).toBeLessThan(GRAPH_WIDTH);
  });
});
