import { describe, expect, it } from 'vitest';
import type { Topic } from '@cindy/device-link';
import { SubscriptionWaits, type SubscriptionPeerState } from '../device-link/subscriptionWait';

const both: Topic[] = ['sessions', 'session:a'];
const quiet: SubscriptionPeerState = { linkOpening: false, reconnecting: false, unresponsive: false, recovery: 'idle' };
const current = () => true;

function setup() {
  const waits = new SubscriptionWaits();
  const phase = (peer: Partial<SubscriptionPeerState> = {}, missing = both, isHeld: (topic: Topic) => boolean = () => true) =>
    waits.phase('mac', missing, isHeld, () => ({ ...quiet, ...peer }));
  return { waits, phase };
}

describe('the step an unconfirmed subscription has reached', () => {
  it('moves to a reported write only when the connection reports one', () => {
    const { waits, phase } = setup();
    const round = waits.begin('mac', both, current);
    expect(phase()).toBe('link_recovery');
    const attempt = round.attempt();
    expect(phase()).toBe('before_handoff');
    attempt.handedOff();
    expect(phase()).toBe('handed_off');
    attempt.writeReported();
    attempt.handedOff();
    expect(phase()).toBe('write_reported');
    round.end();
    expect(phase()).toBe('no_activity');
    expect(phase({}, [])).toBeNull();
  });

  it('ignores late callbacks of an attempt that was already replaced', () => {
    const { waits, phase } = setup();
    const round = waits.begin('mac', both, current);
    const timedOut = round.attempt();
    timedOut.handedOff();
    round.attempt();
    timedOut.writeReported();
    expect(phase()).toBe('before_handoff');
  });

  it.each([
    [{ linkOpening: true, unresponsive: true }, 'peer_link_opening'],
    [{ reconnecting: true, recovery: 'running' }, 'peer_reconnecting'],
    [{ unresponsive: true, recovery: 'waiting-retry' }, 'peer_unresponsive'],
    [{ recovery: 'waiting-retry' }, 'peer_retry_wait'],
    [{ recovery: 'queued' }, 'peer_recovering'],
    [{ recovery: 'running' }, 'peer_recovering'],
    [{}, 'no_activity'],
  ] as const)('falls back to the state of the computer for a topic nobody is sending: %o', (peer, expected) => {
    expect(setup().phase(peer)).toBe(expected);
  });

  it('shows the topic that is furthest behind', () => {
    const { waits, phase } = setup();
    waits.begin('mac', ['sessions'], current).attempt().handedOff();
    expect(phase({}, ['sessions'])).toBe('handed_off');
    expect(phase({ recovery: 'waiting-retry' })).toBe('peer_retry_wait');
    expect(phase({}, both, topic => topic === 'sessions')).toBe('not_held');
  });

  it('judges a superseded request topic by topic', () => {
    const { waits, phase } = setup();
    const stale = new Set<Topic>();
    const round = waits.begin('mac', both, topic => !stale.has(topic));
    round.attempt().handedOff();
    stale.add('session:a');
    expect(phase({}, ['sessions'])).toBe('handed_off');
    expect(phase({}, ['session:a'])).toBe('superseded');
    expect(phase()).toBe('superseded');
    const replacement = waits.begin('mac', ['session:a'], current);
    expect(phase()).toBe('link_recovery');
    replacement.end();
    round.end();
    expect(phase()).toBe('no_activity');
  });

  it('does not blame a superseded request of one topic for another topic that nobody is sending', () => {
    const { waits, phase } = setup();
    waits.begin('mac', ['sessions'], () => false);
    waits.begin('mac', ['sessions'], current).attempt();
    expect(phase()).toBe('no_activity');
  });
});

describe('restarts counted for each topic', () => {
  it('subtracts per topic before taking the largest', () => {
    const { waits } = setup();
    for (let i = 0; i < 6; i += 1) waits.begin('mac', ['sessions'], current).end();
    waits.begin('mac', ['session:a'], current).end();
    const since = waits.track('mac', both);
    expect(since(both)).toBe(0);
    waits.begin('mac', ['sessions'], current).end();
    for (let i = 0; i < 3; i += 1) waits.begin('mac', ['session:a'], current).end();
    waits.begin('mac', ['session:b'], current).end();
    waits.begin('other', both, current).end();
    expect(since(both)).toBe(3);
    expect(since(['sessions'])).toBe(1);
    expect(since([])).toBe(0);
  });

  it('counts the resend after a timeout but not the first attempt', () => {
    const { waits } = setup();
    const since = waits.track('mac', both);
    const round = waits.begin('mac', both, current);
    round.attempt();
    expect(since(both)).toBe(0);
    round.attempt();
    expect(since(both)).toBe(1);
  });

  it('starts again from zero after a release, even while an old request keeps resending', () => {
    const { waits } = setup();
    const old = waits.begin('mac', both, current);
    old.attempt();
    old.attempt();
    const since = waits.track('mac', both);
    waits.forget('mac', ['session:a']);
    expect(since(['session:a'])).toBe(0);
    waits.begin('mac', ['session:a'], current).attempt();
    old.attempt();
    expect(since(['session:a'])).toBe(0);
    expect(since(['sessions'])).toBe(1);
    waits.begin('mac', ['session:a'], current).end();
    expect(since(['session:a'])).toBe(1);
    waits.clear();
    waits.begin('mac', both, current).attempt();
    expect(waits.track('mac', both)(both)).toBe(0);
    expect(since(both)).toBe(0);
  });
});
