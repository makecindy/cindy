import { describe, expect, it, vi } from 'vitest';
import {
  executeMemberTokenLimitCommand,
  executeOwnerTokenLimitCommand,
  parseMemberTokenLimitCommand,
  readOwnedMemberTokenLimitStatus,
  type MemberTokenLimitCommandPorts,
  type OwnerTokenLimitCommandPorts,
} from '../providerShareMemberTokenLimitCore.js';

function makePorts(): MemberTokenLimitCommandPorts {
  let limit: { basis: 'member-input-output-30d'; enabled: boolean; maxTokens: number } | null = null;
  return {
    requireRunning: vi.fn(),
    captureOwner: () => () => undefined,
    refreshHost: vi.fn(async () => undefined),
    preloadUsage: vi.fn(async () => undefined),
    captureMemberWrite: () => () => undefined,
    memberExists: vi.fn(() => true),
    providerName: vi.fn(async () => 'Anthropic'),
    readLimit: () => limit,
    setLimit: vi.fn(async (_provider, _member, next) => { limit = next; }),
    readStatus: () => ({
      state: 'recorded',
      enabled: limit?.enabled === true,
      windowStart: '2026-09-29',
      windowEnd: '2026-10-28',
      nextWindowAt: 1000,
      usedTokens: 20_000_000,
      limitTokens: limit?.maxTokens ?? null,
      wouldBlock: limit !== null && 20_000_000 >= limit.maxTokens,
      blocked: limit?.enabled === true && 20_000_000 >= limit.maxTokens,
    }),
    afterLimitSaved: vi.fn(async () => undefined),
  };
}


function makeOwnerPorts(): OwnerTokenLimitCommandPorts {
  let limit: { basis: 'member-input-output-30d'; enabled: boolean; maxTokens: number } | null = null;
  return {
    requireRunning: vi.fn(), captureOwner: () => () => undefined,
    refreshHost: vi.fn(async () => undefined), preloadUsage: vi.fn(async () => undefined),
    providerName: vi.fn(async () => 'Anthropic'), readLimit: () => limit,
    setLimit: vi.fn(async (_provider, next) => { limit = next; }),
    readStatus: () => ({ state: 'empty', enabled: limit?.enabled === true, windowStart: '2026-09-29', windowEnd: '2026-10-28', nextWindowAt: 1000, usedTokens: 0, limitTokens: limit?.maxTokens ?? null, wouldBlock: false, blocked: false }),
    afterLimitSaved: vi.fn(async () => undefined),
  };
}

describe('providerShareMemberTokenLimitCore', () => {
  it('parses valid get and set commands and rejects malformed payloads', () => {
    expect(parseMemberTokenLimitCommand({
      action: 'get-member-token-limit',
      providerId: 'anthropic',
      memberId: 'mem-1',
    })).toEqual({ action: 'get-member-token-limit', providerId: 'anthropic', memberId: 'mem-1' });
    expect(parseMemberTokenLimitCommand({
      action: 'set-member-token-limit',
      providerId: 'anthropic',
      memberId: 'mem-1',
      tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 50_000_000 },
    })).toEqual({
      action: 'set-member-token-limit',
      providerId: 'anthropic',
      memberId: 'mem-1',
      tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 50_000_000 },
    });
    expect(parseMemberTokenLimitCommand({
      action: 'set-member-token-limit',
      providerId: 'anthropic',
      memberId: 'mem-1',
      tokenLimit: null,
    })).toEqual({ action: 'set-member-token-limit', providerId: 'anthropic', memberId: 'mem-1', tokenLimit: null });
    expect(() => parseMemberTokenLimitCommand({
      action: 'set-member-token-limit',
      providerId: 'anthropic',
      memberId: 'mem-1',
      tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 0 },
    })).toThrow('Invalid member token limit');
    expect(() => parseMemberTokenLimitCommand({
      action: 'get-member-token-limit',
      providerId: 'anthropic',
      memberId: '   ',
    })).toThrow('memberId is required');
  });

  it('reads unlimited default, saves a 30d limit, clears back to unlimited, and rejects missing members', async () => {
    const ports = makePorts();
    const initial = await executeMemberTokenLimitCommand(
      { action: 'get-member-token-limit', providerId: 'anthropic', memberId: 'mem-1' },
      () => undefined,
      ports,
    );
    expect(initial).toMatchObject({
      version: 1,
      providerName: 'Anthropic',
      tokenLimit: null,
      status: { enabled: false, usedTokens: 20_000_000, limitTokens: null, blocked: false },
    });
    const saved = await executeMemberTokenLimitCommand(
      {
        action: 'set-member-token-limit',
        providerId: 'anthropic',
        memberId: 'mem-1',
        tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 10_000_000 },
      },
      () => undefined,
      ports,
    );
    expect(saved).toMatchObject({
      tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 10_000_000 },
      status: { enabled: true, usedTokens: 20_000_000, limitTokens: 10_000_000, blocked: true },
    });
    expect(ports.afterLimitSaved).toHaveBeenCalledTimes(1);
    const cleared = await executeMemberTokenLimitCommand(
      { action: 'set-member-token-limit', providerId: 'anthropic', memberId: 'mem-1', tokenLimit: null },
      () => undefined,
      ports,
    );
    expect(cleared.tokenLimit).toBeNull();
    expect(cleared.status.blocked).toBe(false);

    vi.mocked(ports.memberExists).mockReturnValueOnce(false);
    await expect(executeMemberTokenLimitCommand(
      { action: 'get-member-token-limit', providerId: 'anthropic', memberId: 'gone' },
      () => undefined,
      ports,
    )).rejects.toThrow('NOT_FOUND');
  });

  it('supports an owner token limit without requiring a shared member', async () => {
    expect(parseMemberTokenLimitCommand({ action: 'get-owner-token-limit', providerId: 'anthropic' })).toEqual({ action: 'get-owner-token-limit', providerId: 'anthropic' });
    const ports = makeOwnerPorts();
    const saved = await executeOwnerTokenLimitCommand({ action: 'set-owner-token-limit', providerId: 'anthropic', tokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 42 } }, () => undefined, ports);
    expect(saved).toMatchObject({ tokenLimit: { maxTokens: 42 }, status: { enabled: true } });
    expect(ports.afterLimitSaved).toHaveBeenCalledTimes(1);
  });

  it('returns owned member token limit status only when enabled and fails safely on read errors', () => {
    const status = {
      state: 'recorded' as const,
      enabled: true,
      windowStart: '2026-09-29',
      windowEnd: '2026-10-28',
      nextWindowAt: 1000,
      usedTokens: 5,
      limitTokens: 10,
      wouldBlock: false,
      blocked: false,
    };
    expect(readOwnedMemberTokenLimitStatus('p', 'm', {
      readLimit: () => null,
      readStatus: () => status,
    })).toBeNull();
    expect(readOwnedMemberTokenLimitStatus('p', 'm', {
      readLimit: () => ({ basis: 'member-input-output-30d', enabled: true, maxTokens: 10 }),
      readStatus: () => status,
    })).toEqual(status);
    expect(readOwnedMemberTokenLimitStatus('p', 'm', {
      readLimit: () => { throw new Error('corrupt'); },
      readStatus: () => status,
    })).toBeNull();
  });
});
