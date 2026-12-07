// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  registerStatusBarCard,
  resetStatusBarCardsForTest,
} from '../statusBarCards';

beforeEach(() => {
  resetStatusBarCardsForTest();
});

describe('statusBarCards 互斥协调器', () => {
  it('跨种类互斥：展开的那张让另一张立刻收起，自己不关自己', () => {
    const closeQuota = vi.fn();
    const closeWindow = vi.fn();
    registerStatusBarCard('quota', closeQuota);
    const windowCard = registerStatusBarCard('context-window', closeWindow);

    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it('同种类的第二个实例也能抢到独占权（分屏同时挂载两份底栏）', () => {
    const closePaneA = vi.fn();
    const closePaneB = vi.fn();
    const paneA = registerStatusBarCard('context-window', closePaneA);
    const paneB = registerStatusBarCard('context-window', closePaneB);

    paneB.request();
    expect(closePaneA).toHaveBeenCalledTimes(1);
    expect(closePaneB).not.toHaveBeenCalled();

    paneA.request();
    expect(closePaneB).toHaveBeenCalledTimes(1);
  });

  it('同一实例重复 request 是幂等的（不会反复关别人）', () => {
    const closeQuota = vi.fn();
    registerStatusBarCard('quota', closeQuota);
    const windowCard = registerStatusBarCard('context-window', vi.fn());

    windowCard.request();
    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);
  });

  it('release 只对自己生效：非独占者 release 不会把独占位让给别人', () => {
    const closeQuota = vi.fn();
    const quota = registerStatusBarCard('quota', closeQuota);
    const windowCard = registerStatusBarCard('context-window', vi.fn());

    quota.request();
    windowCard.release();
    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);
  });

  it('release 之后同类实例可以再次抢到独占权', () => {
    const closeQuota = vi.fn();
    registerStatusBarCard('quota', closeQuota);
    const windowCard = registerStatusBarCard('context-window', vi.fn());

    windowCard.request();
    windowCard.release();
    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(2);
  });

  it('卸载（unregister）会清掉自己的登记，并让出独占位', () => {
    const closeQuota = vi.fn();
    const quota = registerStatusBarCard('quota', closeQuota);
    const windowCard = registerStatusBarCard('context-window', vi.fn());

    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);
    windowCard.unregister();
    windowCard.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);

    quota.request();
    expect(closeQuota).toHaveBeenCalledTimes(1);
  });

  it('同种类先注册者卸载后，后注册者仍是有效独占者且不再关已注销实例', () => {
    const closePaneA = vi.fn();
    const closePaneB = vi.fn();
    const paneA = registerStatusBarCard('context-window', closePaneA);
    const paneB = registerStatusBarCard('context-window', closePaneB);

    paneA.request();
    expect(closePaneB).toHaveBeenCalledTimes(1);
    paneA.unregister();
    closePaneB.mockClear();

    paneB.request();
    expect(closePaneA).not.toHaveBeenCalled();
    expect(closePaneB).not.toHaveBeenCalled();
  });
});
