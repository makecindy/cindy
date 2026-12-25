import { describe, expect, it } from 'vitest';

import { withGhostInstallLock } from '../ghostInstallLock';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('withGhostInstallLock', () => {
  it('同一 ghostId 串行:第二笔在第一笔释放前不得进入临界区', async () => {
    const order: string[] = [];
    const first = deferred();
    const a = withGhostInstallLock('ghost-x', async () => {
      order.push('a:start');
      await first.promise;
      order.push('a:end');
    });
    await Promise.resolve();
    const b = withGhostInstallLock('ghost-x', async () => {
      order.push('b:start');
    });
    await Promise.resolve();
    expect(order).toEqual(['a:start']);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('前一笔抛错不卡死后一笔(链在成败后都继续)', async () => {
    const order: string[] = [];
    const failing = withGhostInstallLock('ghost-y', async () => {
      order.push('boom');
      throw new Error('boom');
    });
    const next = withGhostInstallLock('ghost-y', async () => {
      order.push('after');
    });
    await expect(failing).rejects.toThrow('boom');
    await next;
    expect(order).toEqual(['boom', 'after']);
  });

  it('可重入:同一上下文嵌套取同一 id 不自锁', async () => {
    const order: string[] = [];
    await withGhostInstallLock('ghost-z', async () => {
      order.push('outer');
      await withGhostInstallLock('ghost-z', async () => {
        order.push('inner');
        await withGhostInstallLock('ghost-z', async () => {
          order.push('innermost');
        });
      });
    });
    expect(order).toEqual(['outer', 'inner', 'innermost']);
  });

  it('可重入不放宽互斥:嵌套期间外部的同 id 请求仍被挡住', async () => {
    const order: string[] = [];
    const gate = deferred();
    const holder = withGhostInstallLock('ghost-w', async () => {
      await withGhostInstallLock('ghost-w', async () => {
        order.push('nested:enter');
        await gate.promise;
        order.push('nested:exit');
      });
    });
    await Promise.resolve();
    await Promise.resolve();
    const outsider = withGhostInstallLock('ghost-w', async () => {
      order.push('outsider');
    });
    await Promise.resolve();
    expect(order).toEqual(['nested:enter']);
    gate.resolve();
    await Promise.all([holder, outsider]);
    expect(order).toEqual(['nested:enter', 'nested:exit', 'outsider']);
  });

  it('不同 ghostId 并行:互不阻塞', async () => {
    const order: string[] = [];
    const xGate = deferred();
    const x = withGhostInstallLock('ghost-x', async () => {
      order.push('x:start');
      await xGate.promise;
    });
    await Promise.resolve();
    const y = withGhostInstallLock('ghost-y', async () => {
      order.push('y:start');
    });
    await y;
    expect(order).toContain('y:start');
    xGate.resolve();
    await x;
  });
});
