import { describe, it, expect } from 'vitest';
import {
  canFocusWithoutJumpLoad,
  mainContiguousRunStartIndex,
  isInsideMainContiguousRun,
  type LoadedWindowIsland,
} from '@/lib/searchJumpTargeting';

const windowWith = (ids: string[], islands?: LoadedWindowIsland[]) => ({
  messages: ids.map((clientId) => ({ clientId })),
  ...(islands === undefined ? {} : { historyWindowIslands: islands }),
});

describe('搜索跳转落点判定 — 主连续段', () => {
  it('无孤岛且目标在窗口里 → 直接 focus,不必再走 store', () => {
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b', 'c']), 'b')).toBe(true);
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b'], []), 'b')).toBe(true);
  });

  it('目标不在窗口里 → 必须走 store 加载', () => {
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b']), 'zzz')).toBe(false);
  });

  it('目标在孤岛上 → 即便在窗口里也要走 store,让补齐自愈', () => {
    expect(
      canFocusWithoutJumpLoad(
        windowWith(
          ['island-target'],
          [{ oldestClientId: 'island-target', newestClientId: 'island-target' }],
        ),
        'island-target',
      ),
    ).toBe(false);
  });

  it('目标在主段内(最后一座孤岛 newest 边界之后)→ 直接 focus', () => {
    const islands: LoadedWindowIsland[] = [{ oldestClientId: 'a', newestClientId: 'b' }];
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b', 'c', 'd'], islands), 'c')).toBe(true);
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b', 'c', 'd'], islands), 'd')).toBe(true);
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b', 'c', 'd'], islands), 'a')).toBe(false);
    expect(canFocusWithoutJumpLoad(windowWith(['a', 'b', 'c', 'd'], islands), 'b')).toBe(false);
  });

  it('多孤岛时,目标落在两座孤岛之间 → 走 store;落在主段 → 直接 focus', () => {
    const islands: LoadedWindowIsland[] = [
      { oldestClientId: 'a', newestClientId: 'b' },
      { oldestClientId: 'd', newestClientId: 'e' },
    ];
    const window = windowWith(['a', 'b', 'c', 'd', 'e', 'f', 'g'], islands);
    expect(canFocusWithoutJumpLoad(window, 'c')).toBe(false);
    expect(canFocusWithoutJumpLoad(window, 'd')).toBe(false);
    expect(canFocusWithoutJumpLoad(window, 'e')).toBe(false);
    expect(canFocusWithoutJumpLoad(window, 'f')).toBe(true);
    expect(canFocusWithoutJumpLoad(window, 'g')).toBe(true);
  });

  it('孤岛边界行不在窗口里(模型被破坏)→ 保守整窗不连续,一律走 store', () => {
    expect(
      canFocusWithoutJumpLoad(
        windowWith(['x', 'y'], [{ oldestClientId: 'ghost', newestClientId: 'y' }]),
        'y',
      ),
    ).toBe(false);
    expect(
      canFocusWithoutJumpLoad(
        windowWith(['x', 'y'], [{ oldestClientId: 'x', newestClientId: 'ghost' }]),
        'x',
      ),
    ).toBe(false);
  });
});

describe('mainContiguousRunStartIndex', () => {
  it('无孤岛时整窗都是主段', () => {
    expect(mainContiguousRunStartIndex([{ clientId: 'a' }, { clientId: 'b' }], [])).toBe(0);
  });

  it('主段起点 = 最后一个孤岛 newest 边界行之后', () => {
    const messages = [{ clientId: 'a' }, { clientId: 'b' }, { clientId: 'c' }];
    const islands: LoadedWindowIsland[] = [{ oldestClientId: 'a', newestClientId: 'b' }];
    expect(mainContiguousRunStartIndex(messages, islands)).toBe(2);
  });

  it('边界行缺失 → 主段为空(返回 messages.length)', () => {
    const messages = [{ clientId: 'a' }, { clientId: 'b' }];
    const islands: LoadedWindowIsland[] = [{ oldestClientId: 'a', newestClientId: 'nope' }];
    expect(mainContiguousRunStartIndex(messages, islands)).toBe(messages.length);
  });
});

describe('isInsideMainContiguousRun(与 canFocusWithoutJumpLoad 共用同一把尺子)', () => {
  it('目标在窗口外或下标早于主段起点 → false', () => {
    const islands: LoadedWindowIsland[] = [{ oldestClientId: 'a', newestClientId: 'b' }];
    expect(
      isInsideMainContiguousRun(
        [{ clientId: 'a' }, { clientId: 'b' }, { clientId: 'c' }],
        islands,
        'c',
      ),
    ).toBe(true);
    expect(
      isInsideMainContiguousRun(
        [{ clientId: 'a' }, { clientId: 'b' }, { clientId: 'c' }],
        islands,
        'b',
      ),
    ).toBe(false);
    expect(
      isInsideMainContiguousRun(
        [{ clientId: 'a' }, { clientId: 'b' }, { clientId: 'c' }],
        islands,
        'zzz',
      ),
    ).toBe(false);
  });
});
