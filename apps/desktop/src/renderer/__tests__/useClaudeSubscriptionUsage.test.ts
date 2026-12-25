import { describe, expect, it } from 'vitest';

import {
  reduceClaudeSubscriptionPush,
  resolvePersistedClaudeSubscriptionRead,
} from '../hooks/useClaudeSubscriptionUsage';

describe('resolvePersistedClaudeSubscriptionRead', () => {
  it('maps null to clear (main already dropped the snapshot; renderer must follow)', () => {
    expect(resolvePersistedClaudeSubscriptionRead(null)).toEqual({ action: 'clear' });
  });

  it('applies snapshot-shaped objects', () => {
    const snapshot = { fiveHour: { utilization: 10 }, source: 'oauth-endpoint' };
    expect(resolvePersistedClaudeSubscriptionRead(snapshot)).toEqual({
      action: 'apply',
      snapshot,
    });
  });

  it('ignores malformed payloads without touching current state', () => {
    expect(resolvePersistedClaudeSubscriptionRead(undefined)).toEqual({ action: 'ignore' });
    expect(resolvePersistedClaudeSubscriptionRead('nope')).toEqual({ action: 'ignore' });
    expect(resolvePersistedClaudeSubscriptionRead([1, 2])).toEqual({ action: 'ignore' });
  });
});

describe('reduceClaudeSubscriptionPush', () => {
  const current = { fiveHour: { utilization: 10 } };

  it('clears on null broadcasts', () => {
    expect(reduceClaudeSubscriptionPush(current, null)).toBeNull();
  });

  it('replaces with pushed snapshots', () => {
    const next = { fiveHour: { utilization: 20 } };
    expect(reduceClaudeSubscriptionPush(current, next)).toBe(next);
  });

  it('keeps the current value on malformed payloads', () => {
    expect(reduceClaudeSubscriptionPush(current, 'garbage')).toBe(current);
    expect(reduceClaudeSubscriptionPush(current, undefined)).toBe(current);
  });
});
