import { describe, it, expect } from 'vitest';
import { withLock } from '../lock.js';

describe('withLock', () => {
  it('同 key 多次并发 → 严格串行（计数器按序递增）', async () => {
    const order: number[] = [];
    let counter = 0;

    const tasks = Array.from({ length: 10 }, () =>
      withLock('test-skill', async () => {
        const myNum = counter++;
        await new Promise<void>((r) => setTimeout(r, 1));
        order.push(myNum);
        return myNum;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('100 次并发同 skillName → 最终 counter === 100（无竞态）', async () => {
    let counter = 0;
    const tasks = Array.from({ length: 100 }, () =>
      withLock('concurrent-skill', async () => {
        const cur = counter;
        await new Promise<void>((r) => setTimeout(r, 0));
        counter = cur + 1;
      }),
    );
    await Promise.all(tasks);
    expect(counter).toBe(100);
  });

  it('不同 key 并行：三个临界区在某一刻同时开着（而非首尾相接）', async () => {
    const enter: number[] = [];
    const leave: number[] = [];
    const section = async (): Promise<void> => {
      enter.push(Date.now());
      await new Promise<void>((r) => setTimeout(r, 20));
      leave.push(Date.now());
    };

    await Promise.all([
      withLock('key-a', section),
      withLock('key-b', section),
      withLock('key-c', section),
    ]);

    expect(enter).toHaveLength(3);
    expect(leave).toHaveLength(3);
    expect(Math.max(...enter)).toBeLessThan(Math.min(...leave));
  });

  it('前一个 task 失败，后续 task 仍可执行', async () => {
    const results: string[] = [];

    await Promise.allSettled([
      withLock('error-skill', async () => {
        results.push('task1-start');
        throw new Error('task1 failed');
      }),
      withLock('error-skill', async () => {
        results.push('task2');
      }),
    ]);

    expect(results).toContain('task1-start');
    expect(results).toContain('task2');
  });

  it('返回 fn 的 resolved 值', async () => {
    const result = await withLock('return-skill', async () => 42);
    expect(result).toBe(42);
  });
});
