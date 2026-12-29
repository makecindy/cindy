import { describe, expect, it } from 'vitest';
import {
  polylineIntersectsRectInterior,
  routePreviewPeerWire,
  routeStaticPeerWires,
  type WireBounds,
  type WireRect,
} from '../orcaPeerLinkWireRouting';

function buildGridFixture(memberCount: number, columns: number, scale = 1): {
  cards: WireRect[];
  boardBounds: WireBounds;
} {
  const padLeft = 20 * scale;
  const padRight = 32 * scale;
  const padTop = 64 * scale;
  const padBottom = 20 * scale;
  const cardW = 288 * scale;
  const cardH = 66 * scale;
  const colGap = 48 * scale;
  const rowGap = 22 * scale;
  const cards: WireRect[] = [];
  for (let i = 0; i < memberCount; i += 1) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    cards.push({
      id: `s-${i}`,
      x: padLeft + col * (cardW + colGap),
      y: padTop + row * (cardH + rowGap),
      w: cardW,
      h: cardH,
    });
  }
  const rows = Math.ceil(memberCount / columns);
  const boardBounds: WireBounds = {
    x: 0,
    y: 0,
    w: padLeft + columns * cardW + (columns - 1) * colGap + padRight,
    h: padTop + rows * cardH + (rows - 1) * rowGap + padBottom,
  };
  return { cards, boardBounds };
}

describe('orcaPeerLinkWireRouting', () => {
  it('routes every pair in a 14-member 3-column grid without crossing any unrelated card across 70%/100%/130% scales', () => {
    for (const scale of [0.7, 1, 1.3]) {
      const { cards, boardBounds } = buildGridFixture(14, 3, scale);
      for (const origin of cards) {
        const peerIds = cards.filter((c) => c.id !== origin.id).map((c) => c.id);
        const routed = routeStaticPeerWires({
          originId: origin.id,
          peerIds,
          cards,
          boardBounds,
        });
        expect(routed.size).toBe(peerIds.length);
        for (const peerId of peerIds) {
          const wire = routed.get(peerId)!;
          expect(wire.path.startsWith('M ')).toBe(true);
          for (const other of cards) {
            if (other.id === origin.id || other.id === peerId) continue;
            expect(
              polylineIntersectsRectInterior(wire.points, other, 1),
              `scale=${scale} origin=${origin.id} peer=${peerId} crossed ${other.id}`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it('routes hovered preview wire from col 0/1/2 to any target edge without crossing unrelated cards', () => {
    const { cards, boardBounds } = buildGridFixture(14, 3, 1.2);
    for (const origin of cards) {
      const originPort = { x: origin.x + origin.w, y: origin.y + origin.h / 2 };
      for (const target of cards) {
        if (target.id === origin.id) continue;
        const preview = routePreviewPeerWire({
          originId: origin.id,
          originPortPoint: originPort,
          pointerPoint: { x: target.x + target.w * 0.5, y: target.y + target.h * 0.5 },
          hoveredTargetId: target.id,
          cards,
          boardBounds,
        });
        const onLeftEdge = Math.abs(preview.endX - target.x) <= 1;
        const onRightEdge = Math.abs(preview.endX - (target.x + target.w)) <= 1;
        expect(onLeftEdge || onRightEdge).toBe(true);
        for (const other of cards) {
          if (other.id === origin.id || other.id === target.id) continue;
          expect(
            polylineIntersectsRectInterior(preview.points, other, 1),
            `preview origin=${origin.id} target=${target.id} crossed ${other.id}`,
          ).toBe(false);
        }
      }
    }
  });

  it('routes multi-peer fan-out in 4-member 2-column and single-column grids cleanly', () => {
    for (const [count, cols] of [[4, 2], [3, 1]] as const) {
      const { cards, boardBounds } = buildGridFixture(count, cols, 1);
      const origin = cards[0]!;
      const peers = cards.slice(1).map((c) => c.id);
      const routed = routeStaticPeerWires({
        originId: origin.id,
        peerIds: peers,
        cards,
        boardBounds,
      });
      expect(routed.size).toBe(peers.length);
      for (const peerId of peers) {
        const wire = routed.get(peerId)!;
        for (const other of cards) {
          if (other.id === origin.id || other.id === peerId) continue;
          expect(polylineIntersectsRectInterior(wire.points, other, 1)).toBe(false);
        }
      }
    }
  });
});
