import { describe, expect, it } from 'vitest';
import {
  pickClosestWireAtScreenPoint,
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

  it('picks the exact nearest parallel wire independent of all 24 draw-order permutations, zoom levels, and scroll offsets, and reports ambiguous on overlapping trunks', () => {
    const { cards, boardBounds } = buildGridFixture(14, 3, 1);
    const originId = 's-0';
    const targetPeers = ['s-2', 's-5', 's-8', 's-6'];
    const routed = routeStaticPeerWires({
      originId,
      peerIds: targetPeers,
      cards,
      boardBounds,
    });

    const perms = <T,>(arr: readonly T[]): T[][] => (
      arr.length <= 1
        ? [[...arr]]
        : arr.flatMap((item, idx) => perms([...arr.slice(0, idx), ...arr.slice(idx + 1)]).map((rest) => [item, ...rest]))
    );

    const allOrders = perms(targetPeers);
    expect(allOrders).toHaveLength(24);

    for (const zoom of [0.7, 0.8, 1, 1.3]) {
      const svgRect = { left: 120 - 45 * zoom, top: 80 - 30 * zoom, width: boardBounds.w * zoom, height: boardBounds.h * zoom };
      for (const targetId of ['s-2', 's-5', 's-8']) {
        const wire = routed.get(targetId)!;
        const horizontalSeg = wire.points.findIndex((pt, idx) => {
          const next = wire.points[idx + 1];
          return Boolean(next && Math.abs(pt.y - next.y) < 0.5 && Math.abs(next.x - pt.x) > 150);
        });
        expect(horizontalSeg).toBeGreaterThanOrEqual(0);
        const a = wire.points[horizontalSeg]!;
        const b = wire.points[horizontalSeg + 1]!;
        const midX = (a.x + b.x) / 2;
        const midY = a.y;
        const clientX = svgRect.left + midX * zoom;
        const clientY = svgRect.top + midY * zoom;

        for (const order of allOrders) {
          const orderedWires = order.map((peerId) => ({
            peerId,
            hitPoints: routed.get(peerId)!.hitPoints,
          }));
          const picked = pickClosestWireAtScreenPoint({
            wires: orderedWires,
            clientX,
            clientY,
            svgRect,
            scaleX: zoom,
            scaleY: zoom,
          });
          expect(picked.kind, `zoom=${zoom} target=${targetId} order=${order.join(',')}`).toBe('hit');
          if (picked.kind === 'hit') {
            expect(picked.wire.peerId).toBe(targetId);
          }
        }
      }

      const sharedStart = routed.get('s-2')!.points[0]!;
      const sharedClientX = svgRect.left + (sharedStart.x + 10) * zoom;
      const sharedClientY = svgRect.top + sharedStart.y * zoom;
      const orderedWires = targetPeers.map((peerId) => ({
        peerId,
        hitPoints: routed.get(peerId)!.hitPoints,
      }));
      const ambiguousPick = pickClosestWireAtScreenPoint({
        wires: orderedWires,
        clientX: sharedClientX,
        clientY: sharedClientY,
        svgRect,
        scaleX: zoom,
        scaleY: zoom,
      });
      expect(ambiguousPick.kind).toBe('ambiguous');

      const farPick = pickClosestWireAtScreenPoint({
        wires: orderedWires,
        clientX: svgRect.left + 5,
        clientY: svgRect.top + 5,
        svgRect,
        scaleX: zoom,
        scaleY: zoom,
      });
      expect(farPick.kind).toBe('none');
    }
  });

  it('spreads 14-member cross-column parallel wires onto distinct horizontal gutters and keeps draft badge points clear of cards', () => {
    const { cards, boardBounds } = buildGridFixture(14, 3);
    const peerIds = ['s-2', 's-5', 's-8', 's-11'];
    const routed = routeStaticPeerWires({
      originId: 's-0',
      peerIds,
      cards,
      boardBounds,
    });

    const horizontalYs: number[] = [];
    for (const peerId of peerIds) {
      const wire = routed.get(peerId);
      expect(wire).toBeTruthy();
      const longHorizontal = wire!.points.find((pt, idx) => {
        const next = wire!.points[idx + 1];
        return Boolean(next && Math.abs(pt.y - next.y) < 0.5 && Math.abs(next.x - pt.x) > 150);
      });
      expect(longHorizontal).toBeTruthy();
      horizontalYs.push(longHorizontal!.y);

      const bp = wire!.badgePoint;
      for (const card of cards) {
        const insideCard = bp.x >= card.x && bp.x <= card.x + card.w && bp.y >= card.y && bp.y <= card.y + card.h;
        expect(insideCard, `badgePoint for ${peerId} overlaps card ${card.id}`).toBe(false);
      }
    }

    const sortedYs = [...horizontalYs].sort((a, b) => a - b);
    for (let i = 1; i < sortedYs.length; i += 1) {
      expect(sortedYs[i]! - sortedYs[i - 1]!).toBeGreaterThanOrEqual(40);
    }
  });
});
