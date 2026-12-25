import { describe, expect, it, vi } from 'vitest';

import {
  HISTORY_BACKFILL_MAX_REQUESTS,
  HISTORY_BACKFILL_MAX_ROWS,
  backfillHistoryWindowGap,
  findHistoryWindowGap,
  historyWindowGapKey,
  type HistoryWindowGap,
} from '@/session/historyWindowGap';
import type { RemoteMessage } from '@/session/types';

const BASE_MS = Date.parse('2026-07-31T06:00:00.000Z');

function row(id: string, minutes: number): RemoteMessage {
  return {
    id,
    clientId: id,
    sessionId: 'session-1',
    role: 'assistant',
    content: 'text',
    toolUseId: null,
    agentMeta: null,
    createdAt: new Date(BASE_MS + minutes * 60_000).toISOString(),
  };
}

describe('findHistoryWindowGap', () => {
  it('连续窗口没有空洞', () => {
    expect(findHistoryWindowGap([row('a', 0), row('b', 5), row('c', 20)])).toBeNull();
  });

  it('找到跳变两侧的行', () => {
    const gap = findHistoryWindowGap([row('head', 0), row('head-2', 2), row('tail', 140)]);
    expect(gap).toEqual({
      newerId: 'tail',
      olderId: 'head-2',
      newerMs: BASE_MS + 140 * 60_000,
      olderMs: BASE_MS + 2 * 60_000,
      gapMs: 138 * 60_000,
    });
  });

  it('多处跳变时取最靠尾部的一处', () => {
    const gap = findHistoryWindowGap([row('a', 0), row('b', 100), row('c', 300)]);
    expect(gap?.olderId).toBe('b');
    expect(gap?.newerId).toBe('c');
  });

  it('恰好等于阈值不算空洞（严格大于才切）', () => {
    expect(findHistoryWindowGap([row('a', 0), row('b', 30)])).toBeNull();
    expect(findHistoryWindowGap([row('a', 0), row('b', 31)])?.newerId).toBe('b');
  });

  it('跳过本地合成系统卡：它没有服务端对应行，拿它当游标什么都匹配不上', () => {
    const localCard = { ...row('mobile-system-pwd-1', 200), id: 'mobile-system-pwd-1' };
    const gap = findHistoryWindowGap([row('a', 0), row('b', 2), localCard]);
    expect(gap).toBeNull();
  });

  it('时间不可解析的行不参与判定', () => {
    const broken = { ...row('broken', 0), createdAt: 'not-a-date' };
    expect(findHistoryWindowGap([row('a', 0), broken, row('b', 5)])).toBeNull();
  });

  it('空洞 key 取两侧时刻对，同毫秒组换了锚点也不变', () => {
    const before = findHistoryWindowGap([row('older', 0), row('zzz-newer', 140)]) as HistoryWindowGap;
    const after = findHistoryWindowGap([
      row('older', 0),
      row('aaa-newer', 140),
      row('zzz-newer', 140),
    ]) as HistoryWindowGap;

    expect(after.newerId).not.toBe(before.newerId);
    expect(historyWindowGapKey(after)).toBe(historyWindowGapKey(before));
    expect(historyWindowGapKey(before)).toBe(`${BASE_MS}→${BASE_MS + 140 * 60_000}`);
  });

  it('跳过已考察的跳变，继续往更早处找', () => {
    const window = [row('a', 0), row('b', 100), row('c', 300)];
    const tailGap = findHistoryWindowGap(window) as HistoryWindowGap;
    expect(tailGap.newerId).toBe('c');

    const earlierGap = findHistoryWindowGap(window, new Set([historyWindowGapKey(tailGap)]));
    expect(earlierGap).toEqual({
      newerId: 'b',
      olderId: 'a',
      newerMs: BASE_MS + 100 * 60_000,
      olderMs: BASE_MS,
      gapMs: 100 * 60_000,
    });

    const bothConsidered = new Set([
      historyWindowGapKey(tailGap),
      historyWindowGapKey(earlierGap as HistoryWindowGap),
    ]);
    expect(findHistoryWindowGap(window, bothConsidered)).toBeNull();
  });
});

describe('backfillHistoryWindowGap', () => {
  const gap: HistoryWindowGap = {
    newerId: 'tail',
    olderId: 'head',
    newerMs: BASE_MS + 140 * 60_000,
    olderMs: BASE_MS + 2 * 60_000,
    gapMs: 138 * 60_000,
  };

  it('探测发现两行本来就相邻 → 真安静的会话，不翻页也不 merge', async () => {
    const merge = vi.fn();
    const listPage = vi.fn(async () => [row('head', 2)]);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge,
      isCancelled: () => false,
    });

    expect(outcome).toBe('contiguous');
    expect(listPage).toHaveBeenCalledTimes(1);
    expect(listPage).toHaveBeenCalledWith('tail', 1);
    expect(merge).not.toHaveBeenCalled();
  });

  it('fills a 400-row gap using small network pages within the bounded request budget', async () => {
    const history = Array.from({ length: 400 }, (_, i) => row(`m${399 - i}`, 399 - i));
    const merged: string[] = [];
    const listPage = vi.fn(async (before: string, limit: number) => {
      const start = before === 'tail' ? 0 : history.findIndex((r) => r.id === before) + 1;
      return history.slice(start, start + limit);
    });
    const outcome = await backfillHistoryWindowGap({
      newerId: 'tail', olderId: 'm0', newerMs: BASE_MS + 401 * 60_000,
      olderMs: BASE_MS, gapMs: 401 * 60_000,
    }, { listPage, merge: (rows) => merged.push(...rows.map((r) => r.id)), isCancelled: () => false });
    expect(outcome).toBe('covered');
    expect(merged).toEqual(history.map((r) => r.id));
    expect(listPage.mock.calls[0][1]).toBe(1);
    expect(listPage.mock.calls.slice(1).every(([, limit]) => limit === 20)).toBe(true);
    expect(listPage.mock.calls.length).toBeLessThanOrEqual(HISTORY_BACKFILL_MAX_REQUESTS);
  });

  it('探测发现别的行 → 继续翻页直到取回目标行', async () => {
    const merged: string[] = [];
    const pages: Record<string, RemoteMessage[]> = {
      tail: [row('mid-1', 100)],
      'mid-1': [row('mid-3', 80), row('mid-2', 60)],
      'mid-2': [row('head-2', 4), row('head', 2)],
    };
    const listPage = vi.fn(async (before: string) => pages[before] ?? []);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: (rows) => merged.push(...rows.map((r) => r.id)),
      isCancelled: () => false,
    });

    expect(outcome).toBe('covered');
    expect(merged).toEqual(['mid-1', 'mid-3', 'mid-2', 'head-2', 'head']);
    expect(listPage.mock.calls.map((call) => call[0])).toEqual(['tail', 'mid-1', 'mid-2']);
  });

  it('同一毫秒的多行按服务端顺序取页尾，不按 id 字典序', async () => {
    const pages: Record<string, RemoteMessage[]> = {
      tail: [row('aaa', 100), row('mmm', 100), row('zzz', 100)],
      zzz: [row('head', 2)],
    };
    const listPage = vi.fn(async (before: string) => pages[before] ?? []);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('covered');
    expect(listPage.mock.calls.map((call) => call[0])).toEqual(['tail', 'zzz']);
  });

  it('锚点不是同毫秒组最旧那行时，探测沿组内继续往更旧处走，仍判为真安静', async () => {
    const merge = vi.fn();
    const pages: Record<string, RemoteMessage[]> = {
      'tail-b': [row('tail-a', 140)],
      'tail-a': [row('head', 2)],
    };
    const listPage = vi.fn(async (before: string) => pages[before] ?? []);
    const outcome = await backfillHistoryWindowGap({ ...gap, newerId: 'tail-b' }, {
      listPage,
      merge,
      isCancelled: () => false,
    });

    expect(outcome).toBe('contiguous');
    expect(listPage.mock.calls.map((call) => call[0])).toEqual(['tail-b', 'tail-a']);
    expect(listPage).toHaveBeenCalledWith('tail-b', 1);
    expect(listPage).toHaveBeenCalledWith('tail-a', 1);
  });

  it('较旧侧是同毫秒组的另一行时，翻页仍判为已连上', async () => {
    const listPage = vi.fn()
      .mockResolvedValueOnce([row('mid-1', 100)])
      .mockResolvedValueOnce([row('head-a', 2)]);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('covered');
    expect(listPage).toHaveBeenCalledTimes(2);
  });

  it('判定只看本页取回的行，不看合并后的窗口', async () => {
    const listPage = vi.fn()
      .mockResolvedValueOnce([row('mid-1', 100)])
      .mockResolvedValueOnce([row('mid-2', 90)])
      .mockResolvedValueOnce([row('head', 2)]);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('covered');
    expect(listPage).toHaveBeenCalledTimes(3);
  });

  it('翻到历史起点仍未连上 → exhausted', async () => {
    const listPage = vi.fn()
      .mockResolvedValueOnce([row('mid-1', 100)])
      .mockResolvedValueOnce([]);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('exhausted');
  });

  it('游标不前进 → 停手，不进死循环', async () => {
    const listPage = vi.fn(async () => [row('mid-1', 100)]);
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('exhausted');
    expect(listPage.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('超出请求数预算 → budget，交给渲染层守卫兜底', async () => {
    let seq = 0;
    const listPage = vi.fn(async () => {
      seq += 1;
      return [row(`mid-${seq}`, 100 - seq)];
    });
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('budget');
    expect(listPage).toHaveBeenCalledTimes(HISTORY_BACKFILL_MAX_REQUESTS);
  });

  it('超出行数预算 → budget', async () => {
    let seq = 0;
    const listPage = vi.fn(async () => {
      seq += 1;
      return Array.from({ length: 80 }, (_, index) => row(`p${seq}-${index}`, 1000 - seq * 80 - index));
    });
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('budget');
    expect(listPage.mock.calls.length).toBeLessThan(HISTORY_BACKFILL_MAX_REQUESTS);
    expect(seq * 80).toBeGreaterThanOrEqual(HISTORY_BACKFILL_MAX_ROWS);
  });

  it('会话切走 / 锚点行已被移除 → cancelled，且不再 merge', async () => {
    const merge = vi.fn();
    let cancelled = false;
    const listPage = vi.fn(async () => {
      cancelled = true;
      return [row('mid-1', 100)];
    });
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage,
      merge,
      isCancelled: () => cancelled,
    });

    expect(outcome).toBe('cancelled');
    expect(merge).not.toHaveBeenCalled();
  });

  it('请求异常 → failed，不抛给调用方', async () => {
    const outcome = await backfillHistoryWindowGap(gap, {
      listPage: async () => {
        throw new Error('offline');
      },
      merge: () => undefined,
      isCancelled: () => false,
    });

    expect(outcome).toBe('failed');
  });
});
