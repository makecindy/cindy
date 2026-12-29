import { describe, expect, it, vi } from 'vitest';

import {
  GHOST_SESSION_ACTIVITY_TTL_MS,
  GhostSessionActivityTracker,
} from '../ghostSessionActivity';

function makeTracker() {
  const broadcast = vi.fn();
  const timers = new Map<number, () => void>();
  let seq = 0;
  const tracker = new GhostSessionActivityTracker({
    broadcast,
    scheduleTimeout: (fn) => {
      seq += 1;
      timers.set(seq, fn);
      return seq;
    },
    cancelTimeout: (handle) => {
      timers.delete(handle as number);
    },
    log: { debug: vi.fn(), warn: vi.fn() },
  });
  return {
    tracker,
    broadcast,
    fire: (handle: number) => {
      const fn = timers.get(handle);
      timers.delete(handle);
      fn?.();
    },
    pendingTimerIds: () => [...timers.keys()],
  };
}

describe('GhostSessionActivityTracker', () => {
  it('begin → busy 广播一次;done 收口 → idle 广播一次', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.begin('k1', 's1');
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('s1', true);
    expect(tracker.isSessionBusy('s1')).toBe(true);

    tracker.noteCardUpdate('k1', 's1', 'done');
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);
    expect(tracker.isSessionBusy('s1')).toBe(false);
  });

  it('keeps only the runtime owning an active card busy until the card ends or expires', () => {
    const { tracker, fire, pendingTimerIds } = makeTracker();
    tracker.begin('action', 'session', 'org--plugin');
    tracker.noteCardUpdate('other', 'session', 'working', 'other-plugin');

    expect(tracker.hasActivityForRuntime('org--plugin')).toBe(true);
    expect(tracker.hasActivityForRuntime('plugin')).toBe(false);
    tracker.noteCardUpdate('action', 'session', 'done', 'org--plugin');
    expect(tracker.hasActivityForRuntime('org--plugin')).toBe(false);
    expect(tracker.hasActivityForRuntime('other-plugin')).toBe(true);
    fire(pendingTimerIds()[0]!);
    expect(tracker.hasActivityForRuntime('other-plugin')).toBe(false);
  });

  it('同会话多 key 引用计数:最后一个结束才熄', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.begin('k1', 's1');
    tracker.begin('k2', 's1');
    expect(broadcast).toHaveBeenCalledTimes(1);

    tracker.end('k1');
    expect(broadcast).toHaveBeenCalledTimes(1);
    tracker.end('k2');
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);
  });

  it('同 key 重复 begin 只续期,不重复计数/广播;end 幂等', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.begin('k1', 's1');
    tracker.begin('k1', 's1');
    expect(broadcast).toHaveBeenCalledTimes(1);
    tracker.end('k1');
    tracker.end('k1');
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('noteCardUpdate:working 续期(换新 TTL 定时器);null 只给已跟踪 key 续期', () => {
    const { tracker, fire, pendingTimerIds, broadcast } = makeTracker();
    tracker.begin('k1', 's1');
    const [t1] = pendingTimerIds();
    tracker.noteCardUpdate('k1', 's1', 'working');
    fire(t1);
    expect(tracker.isSessionBusy('s1')).toBe(true);

    tracker.noteCardUpdate('k1', null, null);
    expect(tracker.isSessionBusy('s1')).toBe(true);

    tracker.noteCardUpdate('kx', 's2', null);
    expect(tracker.isSessionBusy('s2')).toBe(false);
    expect(broadcast).not.toHaveBeenCalledWith('s2', true);
  });

  it('未跟踪 key 的 working 更新补开(TTL 过期 / 重启后仍在干活)', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.noteCardUpdate('k9', 's9', 'working');
    expect(tracker.isSessionBusy('s9')).toBe(true);
    expect(broadcast).toHaveBeenCalledWith('s9', true);
    tracker.noteCardUpdate('k10', null, 'working');
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('根卡 done 结束原地回应的点击;已给衍生卡供片的点击仍等自己的 done', () => {
    const { tracker, broadcast } = makeTracker();
    const done = (callId: string) => {
      const settle = tracker.captureUpdate(callId, 'done', null);
      tracker.noteCardUpdate(callId, 's1', 'done');
      settle();
    };
    tracker.begin('click1', 's1', 'plugin', { callId: 'root', spawnCallId: 'root::sp1' });
    done('root');
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);

    tracker.begin('click2', 's1', 'plugin', { callId: 'root', spawnCallId: 'root::sp2' });
    tracker.noteCardUpdate('root::sp2', 's1', null);
    done('root');
    expect(tracker.isSessionBusy('s1')).toBe(true);
    done('root::sp2');
    expect(tracker.isSessionBusy('s1')).toBe(false);
  });

  it('同一张根卡上并发的两次点击:一次根卡 done 只结束最早的那次', () => {
    const { tracker } = makeTracker();
    tracker.begin('click1', 's1', 'plugin', { callId: 'root', spawnCallId: 'root::sp1' });
    tracker.begin('click2', 's1', 'plugin', { callId: 'root', spawnCallId: 'root::sp2' });
    tracker.captureUpdate('root', 'done', null)();
    expect(tracker.isActive('click1')).toBe(false);
    expect(tracker.isActive('click2')).toBe(true);
    tracker.captureUpdate('root', 'done', null)();
    expect(tracker.isSessionBusy('s1')).toBe(false);
  });

  it('超时未答复的点击不再算忙,但仍参与归属,到期后清除', () => {
    const { tracker, broadcast, pendingTimerIds, fire } = makeTracker();
    const first = { callId: 'root', spawnCallId: 'root::sp1' };
    const retry = { callId: 'root', spawnCallId: 'root::sp2' };
    tracker.begin('first', 's1', 'plugin', first);
    tracker.settleClick({ clickId: 'first', ...first, answered: false });
    expect([tracker.isActive('first'), tracker.activeCount(), tracker.hasActivityForRuntime('plugin')]).toEqual([false, 0, false]);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);

    tracker.begin('retry', 's1', 'plugin', retry);
    tracker.captureUpdate('root', null, { clickId: 'retry', answered: true })();
    expect(tracker.isSessionBusy('s1')).toBe(true);
    fire(pendingTimerIds()[0]!);
    tracker.captureUpdate('root', null, { clickId: 'retry', answered: true })();
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(pendingTimerIds()).toEqual([]);
  });

  it('TTL 静默超时兜底熄呼吸', () => {
    const { tracker, broadcast, pendingTimerIds, fire } = makeTracker();
    tracker.begin('k1', 's1');
    const [ttl] = pendingTimerIds();
    fire(ttl);
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);
  });

  it('TTL 常量覆盖 mivo 单窗轮询(105s)', () => {
    expect(GHOST_SESSION_ACTIVITY_TTL_MS).toBeGreaterThan(105_000);
  });

  describe('anySessionBusy', () => {
    it('没有任何在途活动时为 false', () => {
      const { tracker } = makeTracker();
      expect(tracker.anySessionBusy()).toBe(false);
    });

    it('任意会话有在途活动即为 true', () => {
      const { tracker } = makeTracker();
      tracker.begin('k1', 's1');
      expect(tracker.anySessionBusy()).toBe(true);
    });

    it('多会话时要等最后一个结束才回到 false', () => {
      const { tracker } = makeTracker();
      tracker.begin('k1', 's1');
      tracker.begin('k2', 's2');
      tracker.end('k1');
      expect(tracker.isSessionBusy('s1')).toBe(false);
      expect(tracker.anySessionBusy()).toBe(true);
      tracker.end('k2');
      expect(tracker.anySessionBusy()).toBe(false);
    });

    it('TTL 兜底熄灭后也回到 false(意识崩了不会永久拦住重启)', () => {
      const { tracker, pendingTimerIds, fire } = makeTracker();
      tracker.begin('k1', 's1');
      expect(tracker.anySessionBusy()).toBe(true);
      const [ttl] = pendingTimerIds();
      fire(ttl);
      expect(tracker.anySessionBusy()).toBe(false);
    });
  });
});
