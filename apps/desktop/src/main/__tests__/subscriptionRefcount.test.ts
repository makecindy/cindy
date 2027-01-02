import { afterEach, describe, expect, it } from 'vitest';
import {
  recordSubscribe,
  recordUnsubscribe,
  recordWindowGone,
  resetAll,
  settleRetiredBatch,
  settleRetiredCleanup,
  topicsStillUnsubscribable,
  __testing,
} from '../device-link/subscriptionRefcount';

afterEach(() => resetAll());

describe('subscriptionRefcount', () => {
  it('subscribe 恒转发全部 topics(幂等),去重', () => {
    expect(recordSubscribe(1, 'devA', ['sessions', 'sessions'])).toEqual(['sessions']);
    expect(recordSubscribe(1, 'devA', ['session:s1'])).toEqual(['session:s1']);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);
  });

  it('两窗口订阅同 (device, topic):前一个 unsubscribe 不降零,后一个才降零', () => {
    recordSubscribe(1, 'devA', ['sessions']);
    recordSubscribe(2, 'devA', ['sessions']);
    expect(__testing.refCount('devA', 'sessions')).toBe(2);

    expect(recordUnsubscribe(1, 'devA', ['sessions'])).toEqual([]);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);

    expect(recordUnsubscribe(2, 'devA', ['sessions'])).toEqual(['sessions']);
    expect(__testing.refCount('devA', 'sessions')).toBe(0);
  });

  it('幂等去重:同窗口重复 subscribe 不叠加计数', () => {
    recordSubscribe(1, 'devA', ['sessions']);
    recordSubscribe(1, 'devA', ['sessions']);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);
    expect(recordUnsubscribe(1, 'devA', ['sessions'])).toEqual(['sessions']);
  });

  it('从未记录的 topic 取消 → 视作降零返回(保持总转发幂等语义)', () => {
    expect(recordUnsubscribe(9, 'ghost', ['session:x'])).toEqual(['session:x']);
  });

  it('recordWindowGone:释放该窗口全部引用,按 device 聚合降零;其它窗口持有的不降零', () => {
    recordSubscribe(1, 'devA', ['sessions', 'session:s1']);
    recordSubscribe(2, 'devA', ['sessions']);
    recordSubscribe(1, 'devB', ['sessions']);

    const gone = recordWindowGone(1);
    const byDevice = Object.fromEntries(gone.map((g) => [g.deviceId, g.topics.sort()]));
    expect(byDevice['devA']).toEqual(['session:s1']);
    expect(byDevice['devB']).toEqual(['sessions']);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);
    expect(__testing.refCount('devA', 'session:s1')).toBe(0);
    expect(__testing.refCount('devB', 'sessions')).toBe(0);
  });

  it('recordWindowGone 对没有任何订阅的窗口 → 空数组', () => {
    recordSubscribe(1, 'devA', ['sessions']);
    expect(recordWindowGone(42)).toEqual([]);
  });

  it('退役批次隔离新窗口代际，且活动引用阻止旧批次退订', () => {
    const registration = Symbol();
    recordSubscribe(1, 'devA', ['sessions'], registration);
    const [batch] = recordWindowGone(1);
    recordSubscribe(1, 'devA', ['sessions']);
    expect(batch.generation).toBe(0);
    expect(batch.token).toBeDefined();
    expect(recordUnsubscribe(1, 'devA', ['sessions'], registration)).toEqual([]);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);
  });

  it('snapshotSubscriptions 返回当前逻辑订阅,供重连后重放', () => {
    recordSubscribe(1, 'devA', ['sessions', 'session:s1']);
    recordSubscribe(2, 'devA', ['sessions']);
    recordSubscribe(3, 'devB', ['session:s2']);

    const all = Object.fromEntries(
      __testing.snapshotSubscriptions().map((item) => [item.deviceId, item.topics.sort()]),
    );
    expect(all).toEqual({
      devA: ['session:s1', 'sessions'],
      devB: ['session:s2'],
    });

    expect(__testing.snapshotSubscriptions('devA')).toEqual([
      { deviceId: 'devA', topics: ['sessions', 'session:s1'] },
    ]);
  });

  it('resetAll 清空所有引用', () => {
    recordSubscribe(1, 'devA', ['sessions']);
    recordSubscribe(2, 'devB', ['session:s1']);
    resetAll();
    expect(__testing.refCount('devA', 'sessions')).toBe(0);
    expect(__testing.refCount('devB', 'session:s1')).toBe(0);
  });

  it('替换成功时只恢复已退订的主题，仍持有的主题完成交接', () => {
    const topics = ['sessions', 'session:s1'];
    recordSubscribe(1, 'devA', topics);
    const [batch] = recordWindowGone(1);
    const replacement = Symbol();
    recordSubscribe(1, 'devA', topics, replacement);
    recordUnsubscribe(1, 'devA', ['session:s1']);
    expect(topicsStillUnsubscribable(batch)).toEqual([]);

    expect(settleRetiredCleanup(1, 'devA', topics, replacement, true)).toEqual([batch]);
    expect(topicsStillUnsubscribable(batch)).toEqual(['session:s1']);
    settleRetiredBatch(batch, ['session:s1']);
    expect(__testing.retiredBatchCount()).toBe(0);
    expect(__testing.refCount('devA', 'sessions')).toBe(1);
  });

  it('退订成功后回收 retired batch', () => {
    recordSubscribe(1, 'devA', ['sessions']);
    const [batch] = recordWindowGone(1);
    expect(__testing.retiredBatchCount()).toBe(1);
    settleRetiredBatch(batch);
    expect(__testing.retiredBatchCount()).toBe(0);
  });
});
