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
    tracker.begin('root::sp1', 's1');
    tracker.noteCardUpdate('root', 's1', 'done');
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);

    tracker.begin('root::sp2', 's1');
    tracker.noteCardUpdate('root::sp2', 's1', 'working');
    tracker.noteCardUpdate('root', 's1', 'done');
    expect(tracker.isSessionBusy('s1')).toBe(true);
    tracker.noteCardUpdate('root::sp2', 's1', 'done');
    expect(tracker.isSessionBusy('s1')).toBe(false);
  });

  it('同一张根卡上并发的两次点击:一次根卡 done 只结束最早的那次', () => {
    const { tracker } = makeTracker();
    tracker.begin('root::sp1', 's1');
    tracker.begin('root::sp2', 's1');
    tracker.noteCardUpdate('root', 's1', 'done');
    expect(tracker.isSessionBusy('s1')).toBe(true);
    tracker.noteCardUpdate('root', 's1', 'done');
    expect(tracker.isSessionBusy('s1')).toBe(false);
  });

  it('根卡 working 心跳不盲删未供片点击;deferInPlaceClickEnd 时根卡 done 只结束根卡自身', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.noteCardUpdate('root', 's1', 'working', 'github');
    tracker.begin('root::sp1', 's1', 'github');
    expect(tracker.activeCount()).toBe(2);

    tracker.noteCardUpdate('root', 's1', 'working', 'github');
    expect(tracker.activeCount()).toBe(2);
    expect(broadcast).toHaveBeenCalledTimes(1);

    tracker.noteCardUpdate('root', 's1', 'done', 'github', { deferInPlaceClickEnd: true });
    expect(tracker.activeCount()).toBe(1);
    expect(tracker.isSessionBusy('s1')).toBe(true);

    tracker.endIfNotWorking('root::sp1');
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith('s1', false);
  });

  it('endIfNotWorking 结束未声明 working 的点击活动,保留显式 working 过程卡', () => {
    const { tracker, broadcast } = makeTracker();
    tracker.begin('root::sp1', 's1', 'play');
    tracker.endIfNotWorking('root::sp1');
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.isSessionBusy('s1')).toBe(false);

    tracker.begin('form-card', 's1', 'mail');
    tracker.noteCardUpdate('form-card', 's1', null, 'mail');
    tracker.endIfNotWorking('form-card');
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.isSessionBusy('s1')).toBe(false);

    tracker.begin('root::sp2', 's1', 'mivo');
    tracker.noteCardUpdate('root::sp2', 's1', 'working', 'mivo');
    tracker.endIfNotWorking('root::sp2');
    expect(tracker.activeCount()).toBe(1);
    expect(tracker.isSessionBusy('s1')).toBe(true);
    expect(broadcast).toHaveBeenLastCalledWith('s1', true);
  });

  it('endRuntime 仅清理目标插件的活动并熄灭对应会话呼吸', () => {
    const { tracker, broadcast, pendingTimerIds } = makeTracker();
    tracker.begin('a1', 's1', 'plugin-a');
    tracker.noteCardUpdate('a2', 's1', 'working', 'plugin-a');
    tracker.begin('b1', 's2', 'plugin-b');

    tracker.endRuntime('plugin-a');
    expect(tracker.hasActivityForRuntime('plugin-a')).toBe(false);
    expect(tracker.isSessionBusy('s1')).toBe(false);
    expect(tracker.hasActivityForRuntime('plugin-b')).toBe(true);
    expect(tracker.isSessionBusy('s2')).toBe(true);
    expect(pendingTimerIds()).toHaveLength(1);
    expect(broadcast).toHaveBeenCalledWith('s1', false);
    expect(broadcast).not.toHaveBeenCalledWith('s2', false);
  });

  it('clear 取消全部定时器,切号静默清理时不向新会话广播 idle', () => {
    const { tracker, broadcast, pendingTimerIds } = makeTracker();
    tracker.begin('k1', 's1', 'plugin-a');
    tracker.begin('k2', 's2', 'plugin-b');
    broadcast.mockClear();

    tracker.clear({ broadcast: false });
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.anySessionBusy()).toBe(false);
    expect(pendingTimerIds()).toHaveLength(0);
    expect(broadcast).not.toHaveBeenCalled();

    tracker.begin('k3', 's3', 'plugin-a');
    broadcast.mockClear();
    tracker.clear();
    expect(tracker.activeCount()).toBe(0);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith('s3', false);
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
