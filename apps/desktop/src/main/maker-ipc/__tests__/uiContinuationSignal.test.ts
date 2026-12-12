import { afterEach, describe, expect, it } from 'vitest';

import {
  onUiContinuation,
  onUiSessionIntervention,
  onUiTurnDispatching,
  onUiTurnUndispatched,
  publishUiContinuation,
  publishUiSessionIntervention,
  publishUiTurnDispatching,
  publishUiTurnUndispatched,
  resetUiContinuationListenersForTest,
} from '../uiContinuationSignal';

afterEach(() => {
  resetUiContinuationListenersForTest();
});

function collectAll() {
  const retry: Array<[string, string]> = [];
  const dispatching: Array<[string, string]> = [];
  const undispatched: Array<[string, string]> = [];
  const intervention: string[] = [];
  const offs = [
    onUiContinuation((s, c) => retry.push([s, c])),
    onUiTurnDispatching((s, c) => dispatching.push([s, c])),
    onUiTurnUndispatched((s, c) => undispatched.push([s, c])),
    onUiSessionIntervention((s) => intervention.push(s)),
  ];
  return {
    retry,
    dispatching,
    undispatched,
    intervention,
    unsubscribeAll: () => offs.forEach((off) => off()),
  };
}

describe('uiContinuationSignal', () => {
  it('四条通道各自独立, 不串台', () => {
    const c = collectAll();
    publishUiContinuation('s1', 'cid-1');
    publishUiTurnDispatching('s2', 'cid-2');
    publishUiTurnUndispatched('s3', 'cid-3');
    publishUiSessionIntervention('s4');

    expect(c.retry).toEqual([['s1', 'cid-1']]);
    expect(c.dispatching).toEqual([['s2', 'cid-2']]);
    expect(c.undispatched).toEqual([['s3', 'cid-3']]);
    expect(c.intervention).toEqual(['s4']);
  });

  it('clientId 原样透传 —— 它是消费方唯一的归属键', () => {
    const c = collectAll();
    publishUiContinuation('s1', 'retry-of-that-exact-message');
    publishUiTurnDispatching('s1', 'retry-of-that-exact-message');
    expect(c.retry[0]?.[1]).toBe('retry-of-that-exact-message');
    expect(c.dispatching[0]?.[1]).toBe('retry-of-that-exact-message');
  });

  it('退订后不再收到', () => {
    const c = collectAll();
    c.unsubscribeAll();
    publishUiContinuation('s1', 'cid-1');
    publishUiTurnDispatching('s1', 'cid-1');
    publishUiTurnUndispatched('s1', 'cid-1');
    publishUiSessionIntervention('s1');
    expect(c.retry).toEqual([]);
    expect(c.dispatching).toEqual([]);
    expect(c.undispatched).toEqual([]);
    expect(c.intervention).toEqual([]);
  });

  it('监听方抛错被吞掉, 且不影响同通道的其它监听方', () => {
    const seen: string[] = [];
    onUiContinuation(() => {
      throw new Error('listener boom');
    });
    onUiContinuation((s) => seen.push(s));
    expect(() => publishUiContinuation('s1', 'cid-1')).not.toThrow();
    expect(seen).toEqual(['s1']);
  });

  it('没有订阅方时发布是 no-op', () => {
    expect(() => publishUiContinuation('s1', 'cid-1')).not.toThrow();
    expect(() => publishUiTurnDispatching('s1', 'cid-1')).not.toThrow();
    expect(() => publishUiTurnUndispatched('s1', 'cid-1')).not.toThrow();
    expect(() => publishUiSessionIntervention('s1')).not.toThrow();
  });
});
