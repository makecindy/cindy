import { describe, expect, it } from 'vitest';
import { RelaySwitchTrace } from '../../remote-agent/relaySwitchLogging';

import {
  createProviderGroupGuestSwitch,
  PROVIDER_GROUP_SWITCH_ARMED_TTL_MS,
  PROVIDER_GROUP_SWITCH_OFFER_TTL_MS,
} from '../guestSwitch';

describe('provider group guest switch tokens', () => {
  it('keeps an offered token for a failed open, then releases it after success', () => {
    const tokens = createProviderGroupGuestSwitch(() => 0);
    expect(tokens.takeForOpen('s1')).toBeUndefined();
    tokens.offer('s1', 'token-a');
    expect(tokens.claim('s1')).toBe(true);
    expect(tokens.claim('s1')).toBe(false);
    expect(tokens.takeForOpen('s2')).toBeUndefined();
    expect(tokens.takeForOpen('s1')).toBe('token-a');
    expect(tokens.takeForOpen('s1')).toBe('token-a');
    tokens.release('s1');
    expect(tokens.takeForOpen('s1')).toBeUndefined();
  });

  it('forgets tokens that are stale, released, or that the user took over from', () => {
    let now = 0;
    const tokens = createProviderGroupGuestSwitch(() => now);
    tokens.offer('s1', 'token-a');
    now += PROVIDER_GROUP_SWITCH_OFFER_TTL_MS + 1;
    expect(tokens.claim('s1')).toBe(false);

    tokens.offer('s1', 'token-b');
    tokens.drop('s1');
    expect(tokens.claim('s1')).toBe(false);

    tokens.offer('s1', 'token-c');
    expect(tokens.claim('s1')).toBe(true);
    tokens.release('s1');
    expect(tokens.takeForOpen('s1')).toBeUndefined();

    tokens.offer('s1', 'token-d');
    expect(tokens.claim('s1')).toBe(true);
    now += PROVIDER_GROUP_SWITCH_ARMED_TTL_MS + 1;
    expect(tokens.takeForOpen('s1')).toBeUndefined();
  });

  it('drops a token already armed for the next open when the user takes over during the handoff', () => {
    const tokens = createProviderGroupGuestSwitch(() => 0);
    tokens.offer('s1', 'token-a');
    expect(tokens.claim('s1')).toBe(true);
    tokens.drop('s1');
    expect(tokens.takeForOpen('s1')).toBeUndefined();
  });

  it.each(['unclaimed expiry', 'armed expiry', 'user takeover'] as const)(
    'logs only the observed end of the handoff on %s', scenario => {
      let now = 0;
      const rows: Record<string, unknown>[] = [];
      const trace = new RelaySwitchTrace('visitor', 'bd2edd3a-98f0-4fe3-a658-c4e3ccd21ad6', 'quota',
        (_message, fields) => rows.push(fields));
      const tokens = createProviderGroupGuestSwitch(() => now);
      tokens.offer('s1', 'fixture-token', trace);
      if (scenario === 'unclaimed expiry') {
        now += PROVIDER_GROUP_SWITCH_OFFER_TTL_MS + 1;
        expect(tokens.hasOffer('s1')).toBe(false);
        expect(tokens.claim('s1')).toBe(false);
      } else {
        expect(tokens.claim('s1')).toBe(true);
        if (scenario === 'armed expiry') now += PROVIDER_GROUP_SWITCH_ARMED_TTL_MS + 1;
        else tokens.drop('s1');
        expect(tokens.takeForOpen('s1')).toBeUndefined();
      }
      expect(rows).toEqual([expect.objectContaining({
        stage: 'handoff', outcome: 'abandoned', reason: scenario === 'user takeover' ? 'cancelled' : 'invalid-offer',
      })]);
      expect(trace.reason).toBe('quota');
    },
  );

  it('marks the next send after the user takes over as a new round, only for tasks that got tokens', () => {
    const tokens = createProviderGroupGuestSwitch(() => 0);
    tokens.drop('plain');
    expect(tokens.takeNewRound('plain')).toBe(false);

    tokens.offer('s1', 'token-a');
    expect(tokens.claim('s1')).toBe(true);
    expect(tokens.takeNewRound('s1')).toBe(false);
    tokens.drop('s1');
    expect(tokens.takeNewRound('s1')).toBe(true);
    expect(tokens.takeNewRound('s1')).toBe(false);
  });
});
