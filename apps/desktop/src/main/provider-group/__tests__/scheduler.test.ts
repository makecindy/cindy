import { describe, expect, it } from 'vitest';

import {
  concurrencyLimitOptionValue,
  concurrencyLimitPatch,
  effectiveConcurrencyLimit,
  normalizeProviderGroupConfig,
} from '../../../shared/providerGroup';
import { ROUTE_STRATEGIES, routeStrategyOf, legacyPoolStrategy } from '../../../shared/routeStrategy';
import {
  applyRouteWeightStep,
  effectiveRouteUrgency,
  pickRouteMember,
  routeMembersFull,
  type PickOptions,
  type SchedulableMember,
} from '../scheduler';
import type { RouteStrategy } from '../../../shared/routeStrategy';

const pickProviderGroupMember = (members: readonly SchedulableMember[], strategy: RouteStrategy, options: PickOptions = {}) =>
  pickRouteMember(members, strategy, options).key;

const m = (key: string, patch: Partial<SchedulableMember> = {}): SchedulableMember => ({
  key,
  usable: true,
  paused: false,
  running: 0,
  limit: 4,
  weight: 1,
  ...patch,
});

describe('pickProviderGroupMember', () => {
  it('skips unusable, paused and already-tried computers', () => {
    const members = [m('a', { usable: false }), m('b', { paused: true }), m('c'), m('d')];
    expect(pickProviderGroupMember(members, 'order')).toBe('c');
    expect(pickProviderGroupMember(members, 'order', { exclude: new Set(['c']) })).toBe('d');
    expect(pickProviderGroupMember(members, 'order', { exclude: new Set(['c', 'd']) })).toBeNull();
  });

  it('least busy picks the computer running the fewest tasks, ties by list order', () => {
    expect(pickProviderGroupMember([m('a', { running: 2 }), m('b', { running: 1 }), m('c', { running: 1 })], 'expiring')).toBe('b');
  });

  it('assigns only computers under their limit and reports when every candidate is full', () => {
    const members = [m('a', { running: 4 }), m('b', { running: 3 })];
    expect(pickProviderGroupMember(members, 'order')).toBe('b');
    const full = [m('a', { running: 5 }), m('b', { running: 4 }), m('off', { usable: false })];
    expect(pickProviderGroupMember(full, 'order')).toBeNull();
    expect(routeMembersFull(full)).toBe(true);
    expect(routeMembersFull([m('off', { usable: false })])).toBe(false);
    expect(routeMembersFull([m('a', { running: 4 }), m('b')], { exclude: new Set(['b']) })).toBe(true);
  });

  it('never fills a computer whose limit is unlimited', () => {
    const members = [m('a', { running: 100, limit: Number.POSITIVE_INFINITY }), m('b', { running: 4 })];
    expect(pickProviderGroupMember(members, 'order')).toBe('a');
    expect(routeMembersFull(members)).toBe(false);
  });

  it('round robin continues after the last picked computer and wraps around', () => {
    const members = [m('a'), m('b'), m('c')];
    expect(pickProviderGroupMember(members, 'rotate', { lastPicked: null })).toBe('a');
    expect(pickProviderGroupMember(members, 'rotate', { lastPicked: 'a' })).toBe('b');
    expect(pickProviderGroupMember(members, 'rotate', { lastPicked: 'c' })).toBe('a');
  });

  it('weighted interleaves picks in proportion to the weights once each pick is recorded', () => {
    const members = [m('a', { weight: 1 }), m('b', { weight: 3 })];
    let counters: Map<string, number> | undefined;
    const picks: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const pick = pickRouteMember(members, 'weighted', { weightCounters: counters });
      picks.push(pick.key!);
      counters = applyRouteWeightStep(counters, pick.weightStep!);
    }
    expect(picks.join('')).toBe('babbbabb');
    expect(pickRouteMember(members, 'weighted', { weightCounters: counters }).key).toBe('b');
    expect(pickRouteMember(members, 'weighted', { weightCounters: counters }).key).toBe('b');
  });

  it('drain stays on the last pick until it cannot take a task, then moves on without going back', () => {
    const members = [m('a'), m('b'), m('c')];
    expect(pickRouteMember(members, 'drain', { lastPicked: 'b' }).key).toBe('b');
    expect(pickRouteMember([m('a'), m('b', { usable: false }), m('c')], 'drain', { lastPicked: 'b' }).key).toBe('c');
    expect(pickRouteMember([m('a'), m('b'), m('c', { running: 4 })], 'drain', { lastPicked: 'c' }).key).toBe('a');
  });

  it('headroom prefers the most quota left and says so only when a quota is readable', () => {
    expect(pickRouteMember([m('a', { headroom: 20 }), m('b', { headroom: 70 }), m('api')], 'headroom')).toEqual({ key: 'b' });
    expect(pickRouteMember([m('a'), m('b')], 'headroom')).toEqual({ key: 'a', plain: true });
  });

  it('keeps the listed order and applies the quota band only to expiring picks', () => {
    const members = [m('first', { urgency: 0.2 }), m('urgent', { urgency: 4 })];
    expect(pickRouteMember(members, 'order').key).toBe('first');
    expect(pickRouteMember(members, 'rotate', { lastPicked: 'urgent' }).key).toBe('first');
    expect(pickRouteMember(members, 'expiring').key).toBe('urgent');
  });

  it('reads the four former pool strategies as their route strategies and writes old names for old peers', () => {
    expect(['least', 'usage', 'round', 'order', 'weight', 'bogus', undefined].map((value) => routeStrategyOf(value)))
      .toEqual(['expiring', 'expiring', 'rotate', 'order', 'weighted', 'expiring', 'expiring']);
    expect(ROUTE_STRATEGIES.map(legacyPoolStrategy)).toEqual(['least', 'order', 'round', 'least', 'order', 'least', 'weight']);
  });

  it('keeps concurrency limits ahead of quota urgency', () => {
    const urgent = m('urgent', { urgency: 5, running: 4 });
    expect(pickProviderGroupMember([urgent, m('calm', { urgency: 0.5 })], 'expiring')).toBe('calm');
    expect(pickProviderGroupMember([m('emptier', { urgency: 0.5, running: 4 }), { ...urgent, running: 6 }], 'expiring')).toBeNull();
  });
});

describe('effective concurrency limit', () => {
  it('treats unset and legacy-default limits as unlimited and keeps chosen limits', () => {
    expect(effectiveConcurrencyLimit({ limit: 4 })).toBe(Number.POSITIVE_INFINITY);
    expect(effectiveConcurrencyLimit({ limit: 4, limitSet: true })).toBe(4);
    expect(effectiveConcurrencyLimit({ limit: 8 })).toBe(8);
    expect(concurrencyLimitOptionValue({ limit: 4 })).toBe('unlimited');
    expect(concurrencyLimitOptionValue({ limit: 4, limitSet: true })).toBe('4');
  });

  it('round-trips the unlimited choice through stored group settings for old and new clients', () => {
    const member = { kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 6, limitSet: true, weight: 1, paused: false };
    const chosen = normalizeProviderGroupConfig({ strategy: 'expiring', autoSwitch: true,
      members: [{ ...member, ...concurrencyLimitPatch(4) }] }, 'anthropic')!;
    expect(effectiveConcurrencyLimit(chosen.members[0])).toBe(4);
    const cleared = normalizeProviderGroupConfig(JSON.parse(JSON.stringify({ ...chosen,
      members: [{ ...chosen.members[0], ...concurrencyLimitPatch(null) }] })), 'anthropic')!;
    expect(cleared.members[0]).toMatchObject({ limit: 4 });
    expect(cleared.members[0]).not.toHaveProperty('limitSet');
    expect(effectiveConcurrencyLimit(cleared.members[0])).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('only the expiring strategy ranks by quota; every other strategy is what the user chose', () => {
  it.each([
    ['expiring', {}, 'urgent'],
    ['order', {}, 'calm'],
    ['rotate', { lastPicked: 'urgent' }, 'calm'],
    ['drain', { lastPicked: 'calm' }, 'calm'],
    ['weighted', {}, 'calm'],
    ['headroom', {}, 'calm'],
    ['cheapest', {}, 'calm'],
  ] as const)('%s', (strategy, options, expected) => {
    expect(pickProviderGroupMember([m('calm', { urgency: 1 }), m('urgent', { urgency: 4, running: 3 })], strategy, options)).toBe(expected);
  });

  it('lets expiring choose the least busy among computers at least 90% as effectively urgent as the most urgent one', () => {
    const similar = [
      m('far', { urgency: 1.79 }),
      m('a', { urgency: 4.75, running: 2, weight: 1 }),
      m('b', { urgency: 3.5, running: 1, weight: 3 }),
      m('c', { urgency: 1.8, weight: 1 }),
    ];
    expect(pickProviderGroupMember(similar, 'expiring')).toBe('c');
    expect(pickProviderGroupMember(similar, 'order')).toBe('far');
  });

  it('drops unreadable members for expiring once one is known, and keeps them for other strategies', () => {
    expect(pickProviderGroupMember([m('shared'), m('own', { urgency: 0.2, running: 3 })], 'expiring')).toBe('own');
    expect(pickProviderGroupMember([m('shared'), m('own', { urgency: 0.2, running: 3 })], 'order')).toBe('shared');
    expect(pickProviderGroupMember([m('a', { running: 1 }), m('b')], 'expiring')).toBe('b');
  });

  it.each([
    ['expiring', {}, 'david'],
    ['order', {}, 'dp'],
    ['rotate', { lastPicked: 'dhl' }, 'david'],
    ['weighted', { weightCounters: new Map([['dp', 0], ['dhl', 0], ['david', 1]]) }, 'david'],
  ] as const)('keeps unreadable provider-group members for %s picks', (strategy, options, expected) => {
    const members = [m('dp', { urgency: 1.2, running: 3 }), m('dhl', { urgency: 1.15, running: 2 }), m('david')];
    expect(pickProviderGroupMember(members, strategy, { ...options, keepUnknownQuota: true })).toBe(expected);
  });

  it('still filters known provider-group members below the urgency band while keeping unreadable ones', () => {
    const members = [m('calm', { urgency: 0.1 }), m('urgent', { urgency: 2, running: 5, limit: 9 }), m('david', { running: 1 })];
    expect(pickProviderGroupMember(members, 'expiring', { keepUnknownQuota: true })).toBe('david');
    expect(pickProviderGroupMember(members.slice(0, 2), 'expiring', { keepUnknownQuota: true })).toBe('urgent');
  });

  it('avoids a nearly full 5-hour window for expiring, even ahead of urgency and of unreadable computers, unless all are like that', () => {
    const tight = m('tight', { urgency: 9, fiveHourTight: true });
    expect(pickProviderGroupMember([tight, m('calm', { urgency: 1 })], 'expiring')).toBe('calm');
    expect(pickProviderGroupMember([tight, m('api')], 'expiring')).toBe('api');
    expect(pickProviderGroupMember([tight, m('also', { urgency: 2, fiveHourTight: true })], 'expiring')).toBe('tight');
    expect(pickProviderGroupMember([tight, m('calm', { urgency: 1 })], 'order')).toBe('tight');
  });

  it('spreads the 5-hour window over running tasks before handing the most urgent member another task', () => {
    const busy = m('busy', { urgency: 9, fiveHourLeft: 40, running: 2 });
    expect(pickProviderGroupMember([busy, m('calm', { urgency: 1, fiveHourLeft: 90 })], 'expiring')).toBe('calm');
    expect(pickProviderGroupMember([m('idle', { urgency: 9, fiveHourLeft: 40 }), m('calm', { urgency: 1, fiveHourLeft: 90 })], 'expiring')).toBe('idle');
    expect(pickProviderGroupMember([m('old', { urgency: 9, fiveHourTight: true }), m('calm', { urgency: 1 })], 'expiring')).toBe('calm');
  });

  it('puts members whose plan is spent after the others under every strategy, and still uses them when alone', () => {
    const spent = m('spent', { urgency: 9, quotaSpent: true });
    for (const strategy of ['expiring', 'order', 'rotate', 'weighted', 'headroom'] as const) {
      expect(pickProviderGroupMember([spent, m('plan', { urgency: 1, headroom: 10 })], strategy)).toBe('plan');
    }
    expect(pickProviderGroupMember([spent, m('plan', { usable: false })], 'order')).toBe('spent');
  });

  describe('balanced tie-breaking and resident load under expiring', () => {
    it('rotates tied running=0 picks after lastPicked when rotateTies is enabled, and keeps list order otherwise', () => {
      const members = [m('local'), m('b'), m('c')];
      const rotated: string[] = [];
      let last: string | null = null;
      for (let i = 0; i < 6; i += 1) {
        const picked: string = pickProviderGroupMember(members, 'expiring', { lastPicked: last, rotateTies: true })!;
        rotated.push(picked);
        last = picked;
      }
      expect(rotated).toEqual(['local', 'b', 'c', 'local', 'b', 'c']);
      expect(pickProviderGroupMember([m('local'), m('b', { running: 1 }), m('c')], 'expiring', {
        lastPicked: 'b', rotateTies: true,
      })).toBe('c');
      expect(pickProviderGroupMember(members, 'expiring', { lastPicked: 'local' })).toBe('local');
    });

    it('breaks equal-running ties by lower residentLoad without ever rejecting or overriding active running', () => {
      const tiedRunning = [
        m('local', { residentLoad: 12 }),
        m('b', { residentLoad: 0 }),
        m('c', { residentLoad: 0 }),
      ];
      expect(pickProviderGroupMember(tiedRunning, 'expiring', { lastPicked: null, rotateTies: true })).toBe('b');
      expect(pickProviderGroupMember(tiedRunning, 'expiring', { lastPicked: 'b', rotateTies: true })).toBe('c');
      expect(pickProviderGroupMember(tiedRunning, 'expiring', { lastPicked: 'c', rotateTies: true })).toBe('b');
      expect(pickProviderGroupMember([
        m('local', { running: 0, residentLoad: 50 }),
        m('b', { running: 1, residentLoad: 0 }),
      ], 'expiring', { lastPicked: 'local', rotateTies: true })).toBe('local');
      const alone = [m('local', { running: 0, limit: 4, residentLoad: 99 })];
      expect(pickProviderGroupMember(alone, 'expiring', { lastPicked: 'local', rotateTies: true })).toBe('local');
      expect(routeMembersFull(alone)).toBe(false);
    });

    it.each([
      ['order', {}, 'local'],
      ['drain', { lastPicked: 'local' }, 'local'],
      ['rotate', { lastPicked: 'local' }, 'b'],
      ['weighted', {}, 'local'],
      ['headroom', {}, 'local'],
      ['cheapest', {}, 'local'],
    ] as const)('does not alter explicit %s semantics when residentLoad and rotateTies are set', (strategy, extra, expected) => {
      const members = [
        m('local', { residentLoad: 40, headroom: 80, cost: 1, weight: 2 }),
        m('b', { residentLoad: 0, headroom: 20, cost: 5, weight: 1 }),
      ];
      expect(pickProviderGroupMember(members, strategy, { ...extra, rotateTies: true })).toBe(expected);
    });
  });

  describe('active-session urgency decay and limit saturation under expiring', () => {
    it('computes effectiveRouteUrgency from active load and finite concurrency limit saturation', () => {
      expect(effectiveRouteUrgency(m('idle', { urgency: 1.2, running: 0, limit: 5 }))).toBeCloseTo(1.2);
      expect(effectiveRouteUrgency(m('capped', { urgency: 1.2, running: 1, limit: 5 }))).toBeCloseTo(1.2 / 1.7);
      expect(effectiveRouteUrgency(m('unlimited', { urgency: 1.2, running: 1, limit: Number.POSITIVE_INFINITY }))).toBeCloseTo(1.2 / 1.5);
      expect(effectiveRouteUrgency(m('pooled', { urgency: 1.2, running: 2, selectionRunning: 0, limit: 8 }))).toBeCloseTo(1.2 / 1.25);
      expect(effectiveRouteUrgency(m('zero', { urgency: 0, running: 2, limit: 5 }))).toBe(0);
      expect(effectiveRouteUrgency(m('unknown', { running: 2, limit: 5 }))).toBeNull();
    });

    it('spreads concurrent new sessions across fresh accounts instead of starving them behind slightly more urgent active accounts', () => {
      const pool = [
        m('old-1', { urgency: 1.09, limit: 5 }),
        m('old-2', { urgency: 1.17, limit: 5 }),
        m('new-1', { urgency: 1.0, limit: 5 }),
        m('new-2', { urgency: 1.0, limit: 5 }),
        m('new-3', { urgency: 1.0, limit: 5 }),
      ];
      const counts = new Map<string, number>();
      let last: string | null = null;
      for (let i = 0; i < 10; i += 1) {
        const key: string = pickProviderGroupMember(pool, 'expiring', { lastPicked: last, rotateTies: true })!;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        const picked = pool.find((member) => member.key === key)!;
        picked.running += 1;
        last = key;
      }
      expect(Object.fromEntries(counts)).toEqual({
        'old-2': 2,
        'old-1': 2,
        'new-1': 2,
        'new-2': 2,
        'new-3': 2,
      });
    });

    it('still prioritizes a genuinely expiring account over idle accounts until its limit is reached', () => {
      const pool = [
        m('expiring-soon', { urgency: 14.0, limit: 5 }),
        m('calm', { urgency: 1.0, limit: 5 }),
      ];
      const picks: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const key = pickProviderGroupMember(pool, 'expiring')!;
        picks.push(key);
        pool.find((member) => member.key === key)!.running += 1;
      }
      expect(picks).toEqual(['expiring-soon', 'expiring-soon', 'expiring-soon', 'expiring-soon', 'expiring-soon', 'calm']);
    });

    it('avoids saturating a lower-limit account before a higher-limit peer with equal urgency', () => {
      const pool = [
        m('small', { urgency: 1.0, running: 1, limit: 2 }),
        m('large', { urgency: 1.0, running: 1, limit: 6 }),
      ];
      expect(pickProviderGroupMember(pool, 'expiring')).toBe('large');
    });

    it('applies the same load decay during failover re-selection when excluding failed members', () => {
      const pool = [
        m('failed', { urgency: 2.0, running: 0, limit: 5 }),
        m('busy', { urgency: 1.4, running: 1, limit: 5 }),
        m('idle', { urgency: 1.0, running: 0, limit: 5 }),
      ];
      expect(pickProviderGroupMember(pool, 'expiring', { exclude: new Set(['failed']) })).toBe('idle');
    });
  });
});
