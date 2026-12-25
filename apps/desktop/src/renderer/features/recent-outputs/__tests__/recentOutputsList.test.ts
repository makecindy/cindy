import { describe, expect, it } from 'vitest';

import type { RecentOutputItem, RecentOutputsPage } from '../../../../shared/recentOutputs';
import {
  appendOlderPage,
  EMPTY_RECENT_OUTPUTS,
  groupOutputsByDay,
  replaceNewest,
} from '../recentOutputsList';

function output(name: string, createdAt: number, fields: Partial<RecentOutputItem> = {}): RecentOutputItem {
  return {
    key: `/garden/${name}`, path: `/garden/${name}`, name, createdAt, missing: false, delivered: false,
    sessionId: 's1', sessionTitle: 'Garden', anchor: null, ...fields,
  };
}

function page(items: RecentOutputItem[], fields: Partial<RecentOutputsPage> = {}): RecentOutputsPage {
  return { items, supersededKeys: [], nextCursor: null, ...fields };
}

const shown = (list: { items: RecentOutputItem[] }) => list.items.map((item) => [item.name, item.createdAt]);

describe('recent outputs list', () => {
  it('keeps the newest version of a file and hides ones a later page says were replaced', () => {
    const first = appendOlderPage(EMPTY_RECENT_OUTPUTS, page([output('plan.pdf', 50)], {
      supersededKeys: ['/garden/draft.html', '/garden/sent.html'], nextCursor: { createdAt: 40, id: 'm' },
    }));
    const list = appendOlderPage(first, page([
      output('sent.html', 35, { delivered: true }), output('draft.html', 30), output('plan.pdf', 20), output('map.png', 10),
    ]));
    expect(shown(list)).toEqual([['plan.pdf', 50], ['sent.html', 35], ['map.png', 10]]);
    expect(list.cursor).toBeNull();
  });

  it('puts new files on top after a refresh, drops vanished ones and keeps how far back it had read', () => {
    const list = appendOlderPage(EMPTY_RECENT_OUTPUTS, page(
      [output('gone.pdf', 50), output('plan.pdf', 45), output('map.png', 10)],
      { nextCursor: { createdAt: 5, id: 'old' } },
    ));
    const newest = appendOlderPage(EMPTY_RECENT_OUTPUTS, page(
      [output('new.csv', 60), output('plan.pdf', 45, { missing: true })],
      { nextCursor: { createdAt: 40, id: 'mid' } },
    ));
    const merged = replaceNewest(list, newest);
    expect(shown(merged)).toEqual([['new.csv', 60], ['plan.pdf', 45], ['map.png', 10]]);
    expect(merged.items[1]?.missing).toBe(true);
    expect(merged.cursor).toEqual({ createdAt: 5, id: 'old' });
  });

  it('groups by calendar day', () => {
    const now = new Date(2026, 2, 10, 9);
    const at = (day: number, hour: number) => new Date(2026, 2, day, hour).getTime();
    const days = groupOutputsByDay(
      [output('a.csv', at(10, 8)), output('b.csv', at(9, 23)), output('c.csv', at(9, 1)), output('d.csv', at(3, 12))],
      now,
    );
    expect(days.map((day) => [day.daysAgo, day.items.map((item) => item.name)])).toEqual([
      [0, ['a.csv']], [1, ['b.csv', 'c.csv']], [7, ['d.csv']],
    ]);
  });
});
