import { describe, expect, it } from 'vitest';

import type { Provider } from '@cindy/model-providers';

import {
  COMMAND_CODE_CREDITS_ENDPOINT,
  commandCodeUsageEndpoint,
  isCommandCodeProvider,
  parseCommandCodeSubscription,
  parseCommandCodeUsage,
} from '../commandCodeUsage';

// Unit tier: pure endpoint matching and billing payload parsing for Command Code (#14027).
// Coverage gap: Command Code had no quota endpoint matcher or billing parser before this change.
describe('commandCodeUsage', () => {
  it('recognizes official Command Code provider routes and rejects proxies or extra URL parts', () => {
    expect(commandCodeUsageEndpoint('https://api.commandcode.ai/provider')).toBe(
      COMMAND_CODE_CREDITS_ENDPOINT,
    );
    expect(commandCodeUsageEndpoint('https://api.commandcode.ai/provider/v1')).toBe(
      COMMAND_CODE_CREDITS_ENDPOINT,
    );
    expect(commandCodeUsageEndpoint('https://api.commandcode.ai/provider/v1/')).toBe(
      COMMAND_CODE_CREDITS_ENDPOINT,
    );
    expect(commandCodeUsageEndpoint('https://proxy.example/provider/v1')).toBeNull();
    expect(commandCodeUsageEndpoint('http://api.commandcode.ai/provider/v1')).toBeNull();
    expect(commandCodeUsageEndpoint('https://api.commandcode.ai/v1')).toBeNull();
    expect(commandCodeUsageEndpoint('https://api.commandcode.ai/provider?key=1')).toBeNull();
    expect(commandCodeUsageEndpoint('https://user:pass@api.commandcode.ai/provider')).toBeNull();
  });

  it('matches only enabled apiKey Command Code providers', () => {
    const provider = {
      id: 'command-code',
      name: 'Command Code',
      source: 'user',
      auth: { method: 'apiKey' },
      agents: ['claude-code', 'codex'],
      models: {},
      routing: {
        'claude-code': { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.commandcode.ai/provider/v1', authStrategy: 'api-key-header', disabled: true },
      },
    } as unknown as Provider;

    expect(isCommandCodeProvider(provider)).toBe(true);
    expect(isCommandCodeProvider(provider, 'claude-code')).toBe(true);
    expect(isCommandCodeProvider(provider, 'codex')).toBe(false);
    expect(isCommandCodeProvider({ ...provider, auth: { method: 'oauth' } } as unknown as Provider)).toBe(false);
  });

  it('parses fiveHour, weekly, and monthly windows without mixing purchased credits', () => {
    const subscription = parseCommandCodeSubscription({
      success: true,
      data: {
        planId: 'goat',
        status: 'active',
        currentPeriodEnd: '2026-12-30T00:00:00Z',
      },
    });
    expect(subscription).toEqual({
      planId: 'goat',
      currentPeriodEnd: Date.parse('2026-12-30T00:00:00Z'),
    });

    const snapshot = parseCommandCodeUsage(
      {
        credits: {
          monthlyCredits: 680,
          monthlyCreditsGranted: 1000,
          purchasedCredits: 500,
        },
        windowLimits: {
          fiveHour: { used: 32, cap: 100, resetAt: '2026-11-30T10:00:00Z' },
          weekly: { used: 40, cap: 200, resetAt: 1796000000 },
        },
      },
      1_795_900_000_000,
      subscription,
    );

    expect(snapshot).toEqual({
      kind: 'command-code-quota',
      planId: 'goat',
      monthlyCredits: 680,
      monthlyCreditsGranted: 1000,
      fetchedAt: 1_795_900_000_000,
      windows: [
        { id: 'fiveHour', usedPercent: 32, resetsAt: Date.parse('2026-11-30T10:00:00Z') },
        { id: 'weekly', usedPercent: 20, resetsAt: 1_796_000_000_000 },
        { id: 'monthly', usedPercent: 32, resetsAt: Date.parse('2026-12-30T00:00:00Z') },
      ],
    });
  });

  it('omits monthly window when monthlyCreditsGranted is absent and preserves null reset timestamps', () => {
    expect(parseCommandCodeSubscription({ success: true, data: null })).toBeNull();

    const snapshot = parseCommandCodeUsage(
      {
        credits: {
          monthlyCredits: 250,
          windowLimits: {
            fiveHour: { used: 10, cap: 50 },
          },
        },
      },
      1_795_900_000_000,
      null,
    );

    expect(snapshot).toEqual({
      kind: 'command-code-quota',
      planId: null,
      monthlyCredits: 250,
      monthlyCreditsGranted: null,
      fetchedAt: 1_795_900_000_000,
      windows: [{ id: 'fiveHour', usedPercent: 20, resetsAt: null }],
    });
  });

  it('skips rate windows when used is missing, null, or non-numeric instead of reporting 100% remaining', () => {
    const snapshot = parseCommandCodeUsage(
      {
        credits: { monthlyCredits: 100 },
        windowLimits: {
          fiveHour: { cap: 100, used: null },
          weekly: { cap: 200, used: 'invalid' },
        },
      },
      1_795_900_000_000,
      null,
    );
    expect(snapshot.windows).toEqual([]);
  });

  it('rejects malformed credits or subscription payloads', () => {
    expect(() => parseCommandCodeUsage(null, 1)).toThrow();
    expect(() => parseCommandCodeUsage({ credits: {} }, 1)).toThrow();
    expect(() => parseCommandCodeSubscription({ success: false, data: null })).toThrow();
    expect(() => parseCommandCodeSubscription({ success: true, data: { status: 'active' } })).toThrow();
  });
});
