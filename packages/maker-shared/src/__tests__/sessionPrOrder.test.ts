import { expect, it } from 'vitest';
import { orderSessionPrs, type PrStatusKind } from '../sessionPrRefs';

it('sorts by pins, explicit priority, settlement and recency with stable ties', () => {
  const row = (id: string, lastSeenAt: number, status?: PrStatusKind, pinned = false, priority = 0) => ({
    id, lastSeenAt, pinned, priority,
    status: status ? {
      ok: true as const, status, owner: 'fixture', repo: 'demo', prNumber: 1,
      title: id, htmlUrl: '', branch: '', unresolvedCount: null,
    } : null,
  });
  const rows = [
    row('closed', 30, 'closed'),
    row('manual', 2, 'merged', false, 1),
    row('open', 4, 'open'),
    row('pinned', 1, 'merged', true),
    row('unknown', 10),
    row('draft', 4, 'draft'),
    row('merged', 20, 'merged'),
  ];
  expect(orderSessionPrs(rows, (item) => item, (item) => item.status).map((item) => item.id))
    .toEqual(['pinned', 'manual', 'unknown', 'open', 'draft', 'closed', 'merged']);
});
