import { afterEach, describe, expect, it } from 'vitest';

import {
  _resetSessionLastLiveUsageForTests,
  forgetSessionLastLiveUsage,
  forgetSessionZeroUsageFailure,
  getSessionLastLiveUsage,
  hasSessionZeroUsageFailure,
  rememberSessionLastLiveUsage,
  rememberSessionZeroUsageFailure,
} from '../sessionLastLiveUsage';

afterEach(() => {
  _resetSessionLastLiveUsageForTests();
});

describe('sessionLastLiveUsage', () => {
  it('remembers the live usage captured when the runtime closes', () => {
    rememberSessionLastLiveUsage('session-1', { contextTokens: 26_921, contextWindow: 1_000_000 });
    expect(getSessionLastLiveUsage('session-1')).toMatchObject({
      contextTokens: 26_921,
      contextWindow: 1_000_000,
    });
    expect(getSessionLastLiveUsage('session-1')!.capturedAtMs).toBeGreaterThan(0);
  });

  it('keeps the earlier trustworthy value when the close snapshot is missing or malformed', () => {
    rememberSessionLastLiveUsage('session-1', { contextTokens: 26_921, contextWindow: 1_000_000 });
    rememberSessionLastLiveUsage('session-1', undefined);
    rememberSessionLastLiveUsage('session-1', { contextTokens: Number.NaN, contextWindow: 1 });
    rememberSessionLastLiveUsage('session-1', { contextTokens: -1, contextWindow: 1 });
    rememberSessionLastLiveUsage('session-1', { contextTokens: 1, contextWindow: Number.NaN });
    expect(getSessionLastLiveUsage('session-1')?.contextTokens).toBe(26_921);
  });

  it('forgets a session entry', () => {
    rememberSessionLastLiveUsage('session-1', { contextTokens: 1, contextWindow: 2 });
    forgetSessionLastLiveUsage('session-1');
    expect(getSessionLastLiveUsage('session-1')).toBeUndefined();
  });

  it('treats a never-closed session as unknown (conservative cold-start fallback)', () => {
    expect(getSessionLastLiveUsage('session-unknown')).toBeUndefined();
  });

  it('tracks zero-usage terminal failures only for the matching native session without prior usage', () => {
    rememberSessionZeroUsageFailure('session-1', 'native-1', { contextTokens: 0 }, { inputTokens: 0, outputTokens: 0 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(true);
    expect(hasSessionZeroUsageFailure('session-1', 'native-2')).toBe(false);

    rememberSessionLastLiveUsage('session-1', { contextTokens: 0, contextWindow: 200_000 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(true);

    rememberSessionLastLiveUsage('session-1', { contextTokens: 1200, contextWindow: 200_000 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(false);

    rememberSessionZeroUsageFailure('session-1', 'native-1', { contextTokens: 0 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(false);

    forgetSessionLastLiveUsage('session-1');
    rememberSessionZeroUsageFailure('session-1', 'native-1', { contextTokens: 0 }, { inputTokens: 42 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(false);

    rememberSessionZeroUsageFailure('session-1', 'native-1', { contextTokens: 0 });
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(true);
    forgetSessionZeroUsageFailure('session-1');
    expect(hasSessionZeroUsageFailure('session-1', 'native-1')).toBe(false);
  });
});
