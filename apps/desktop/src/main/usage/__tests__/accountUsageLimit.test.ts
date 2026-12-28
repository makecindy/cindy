import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; auth: { native?: string }; subscriptionPool?: 'anthropic' | 'openai' }>,
  codex: vi.fn(),
  claude: vi.fn(),
  xai: vi.fn(),
  accountUsage: vi.fn(),
}));

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: mocks.providers }),
}));
vi.mock('../../usageBroadcaster.js', () => ({
  readCodexAccountUsageSnapshot: mocks.codex,
  readClaudeSubscriptionUsageSnapshot: mocks.claude,
  readXaiSubscriptionUsageSnapshot: mocks.xai,
}));
vi.mock('../subscriptionAccountUsage.js', () => ({
  readSubscriptionAccountUsage: mocks.accountUsage,
}));

import {
  claudeAccountUsageLimit,
  codexAccountUsageLimit,
  readAccountUsageLimit,
  readRemoteAccountUsageLimit,
  readRemotePoolUsageLimit,
  sessionUsesOtherMachineAccount,
  subscriptionFamilyOf,
  subscriptionPoolAccountUsageLimit,
  xaiAccountUsageLimit,
} from '../accountUsageLimit';
import { CodexResetAutoUse, DEFAULT_CODEX_RESET_AUTO_USE } from '../codexResetAutoUse';
import { createCodexAccountUsageSnapshotReader } from '../codexAccountUsageRefresh';
import { UsageLimitAutoResume } from '../../maker-ipc/usageLimitAutoResume';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import type { CodexAccountUsagePayload } from '../../usageBroadcaster';
import { readLegacySubscriptionQuota } from '../../subscription-accounts/legacyQuota';

describe('sessionUsesOtherMachineAccount', () => {
  it.each(['claude', 'codex'] as const)('keeps the exhausted task account reset time with a usable %s pool', async family => {
    const reset = Date.now() / 1000 + 3600;
    const now = Date.now();
    const bucket = { limitId: 'codex', limitName: null, updatedAt: now,
      primary: { usedPercent: 12, resetsAt: reset, windowMinutes: 300 }, secondary: null };
    const pool = async () => ({
      claudeUsage: { updatedAt: now, fiveHour: { utilization: 12, resetsAt: reset }, sevenDay: null, scoped: [] },
      codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket },
    });
    const invoke = async (_device: string, channel: string, args: unknown[]) => {
      const projected = await readLegacySubscriptionQuota(pool, channel, args);
      return { ok: true, result: projected === undefined
        ? family === 'claude' ? { fiveHour: { utilization: 100, resetsAt: reset } }
          : { primary: { usedPercent: 100, resetsAt: reset } }
        : projected };
    };
    const limit = await readRemoteAccountUsageLimit({ deviceId: 'remote', family,
      providerId: family === 'claude' ? 'anthropic' : 'openai', agentKind: family === 'claude' ? 'claude-code' : 'codex' }, invoke);
    expect(limit).toEqual({ limited: true, resetAtMs: reset * 1000 });
  });

  it.each(['codex', 'claude-code', 'pi'])('reads the pinned native account reset time for remote %s', async agentKind => {
    const now = Date.now();
    const reset = now / 1000 + 3600;
    const bucket = { limitId: 'codex', limitName: null, updatedAt: now,
      primary: { usedPercent: 100, resetsAt: reset, windowMinutes: 300 }, secondary: null };
    const pool = vi.fn(async () => null);
    const session = vi.fn(async () => ({ codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket } }));
    const invoke = async (_device: string, channel: string, args: unknown[]) => ({ ok: true,
      result: await readLegacySubscriptionQuota(pool, channel, args, session) });
    const limit = await readRemoteAccountUsageLimit({ deviceId: 'remote', family: 'codex',
      providerId: 'openai', agentKind, sdkSessionId: 'native-task', modelId: 'chatgpt/gpt-5.5' }, invoke);
    expect(limit).toEqual({ limited: true, resetAtMs: reset * 1000 });
    expect(session).toHaveBeenCalledExactlyOnceWith('openai', 'native-task');
    expect(pool).not.toHaveBeenCalled();
  });

  it('reads the executing computer and rejects an unverified named-account reply', async () => {
    const reset = Date.now() / 1000 + 86400;
    const invoke = vi.fn(async () => ({ ok: true, result: {
      fiveHour: { utilization: 100, resetsAt: reset - 3600 },
      sevenDay: { utilization: 100, resetsAt: reset }, scoped: [],
    } }));
    const route = { deviceId: 'remote', providerId: 'anthropic', family: 'claude' as const, agentKind: 'claude-code' };
    expect(await readRemoteAccountUsageLimit(route, invoke)).toEqual({ limited: true, resetAtMs: reset * 1000 });
    expect(invoke).toHaveBeenCalledWith('remote', 'maker:usage:claude-subscription', ['anthropic', true, 'default-subscription-account']);
    expect(await readRemoteAccountUsageLimit({ ...route, providerId: 'named' }, invoke)).toBeNull();
    expect(mocks.claude).not.toHaveBeenCalled();
  });

  it('reads remote pool usage without a session scope for Claude and Codex pools', async () => {
    const now = Date.now();
    const soonReset = Math.floor(now / 1000) + 2200;
    const invoke = vi.fn(async (_device: string, channel: string) => ({
      ok: true,
      result: channel === 'maker:usage:claude-subscription'
        ? { providerId: 'anthropic', fiveHour: { utilization: 100, resetsAt: soonReset }, sevenDay: null, scoped: [] }
        : {
            providerId: 'openai',
            appServerBuckets: {
              codex: { limitId: 'codex', limitName: null, updatedAt: now, primary: { usedPercent: 100, resetsAt: soonReset, windowMinutes: 300 }, secondary: null },
            },
            webSnapshot: null,
          },
    }));
    expect(await readRemotePoolUsageLimit({
      deviceId: 'mini', providerId: 'anthropic', family: 'claude', agentKind: 'claude-code', modelId: 'claude-fable-5-2',
    }, invoke)).toEqual({ limited: true, resetAtMs: soonReset * 1000 });
    expect(invoke).toHaveBeenCalledWith('mini', 'maker:usage:claude-subscription', ['anthropic', true]);
    expect(await readRemotePoolUsageLimit({
      deviceId: 'mini', providerId: 'openai', family: 'codex', agentKind: 'pi', modelId: 'chatgpt/gpt-6',
    }, invoke)).toEqual({ limited: true, resetAtMs: soonReset * 1000 });
    expect(invoke).toHaveBeenCalledWith('mini', 'maker:usage:account', ['codex', 'openai']);
  });

  it('keeps reading webSnapshot for a single-account remote Pi session instead of forcing nativeAccountPool', async () => {
    const now = Date.now();
    const soonReset = Math.floor(now / 1000) + 2200;
    const laterReset = Math.floor(now / 1000) + 3 * 86400;
    const appServerBuckets = {
      codex: { limitId: 'codex', limitName: null, updatedAt: now, primary: { usedPercent: 100, resetsAt: soonReset, windowMinutes: 300 }, secondary: null },
    };
    const route = { deviceId: 'mini', providerId: 'openai', family: 'codex' as const, agentKind: 'pi', modelId: 'chatgpt/gpt-6' };

    const withWebSnapshot = vi.fn(async () => ({
      ok: true,
      result: {
        appServerBuckets,
        webSnapshot: { secondary: { usedPercent: 100, resetsAt: laterReset, windowMinutes: 10080 } },
      },
    }));
    expect(await readRemotePoolUsageLimit(route, withWebSnapshot)).toEqual({ limited: true, resetAtMs: laterReset * 1000 });

    const withWebSnapshotAndProviderId = vi.fn(async () => ({
      ok: true,
      result: {
        providerId: 'openai',
        appServerBuckets,
        webSnapshot: { secondary: { usedPercent: 20, resetsAt: laterReset, windowMinutes: 10080 } },
      },
    }));
    expect(await readRemotePoolUsageLimit(route, withWebSnapshotAndProviderId)).toEqual({ limited: false, resetAtMs: null });

    const withoutWebSnapshotOrPool = vi.fn(async () => ({
      ok: true,
      result: {
        appServerBuckets,
        webSnapshot: null,
      },
    }));
    expect(await readRemotePoolUsageLimit(route, withoutWebSnapshotOrPool)).toBeNull();
  });

  it('SSH 远程工作区与远程 Agent(含分享来的供应商)都用另一台机器的账号', () => {
    expect(sessionUsesOtherMachineAccount({ remoteHostId: 'host-1' })).toBe(true);
    expect(sessionUsesOtherMachineAccount({ agentDeviceId: 'device-agent' })).toBe(true);
    expect(sessionUsesOtherMachineAccount({ agentDeviceId: 'share:share-1' })).toBe(true);
  });

  it('Agent 在本机运行的任务读本机账号', () => {
    expect(sessionUsesOtherMachineAccount({ remoteHostId: null, agentDeviceId: null })).toBe(false);
    expect(sessionUsesOtherMachineAccount({})).toBe(false);
    expect(sessionUsesOtherMachineAccount(null)).toBe(false);
  });

  it('普通任务与目标模式都按它判定,且任务行快照带上 agentDeviceId', () => {
    const read = (relative: string) => readFileSync(resolve(__dirname, relative), 'utf8');
    expect(read('../../maker-ipc/register.ts')).toContain('sessionUsesOtherMachineAccount(row)');
    expect(read('../../goal-host/index.ts')).toContain('sessionUsesOtherMachineAccount(row)');
    expect(read('../../goal-host/index.ts')).toContain(
      'if (row?.agentDeviceId && !row.remoteHostId) return null;',
    );
    expect(read('../../localDb/sessionBatchReads.ts')).toContain(
      'agentDeviceId: sessions.agentDeviceId,',
    );
  });
});

const NOW_SEC = Math.floor(Date.now() / 1000);
const RESET_5H = NOW_SEC + 3 * 60 * 60;
const RESET_WEEK = NOW_SEC + 5 * 24 * 60 * 60;

beforeEach(() => {
  mocks.providers = [];
  mocks.codex.mockReset();
  mocks.claude.mockReset();
  mocks.xai.mockReset();
  mocks.accountUsage.mockReset();
});

describe('codexAccountUsageLimit', () => {
  it.each(['pi', 'claude-code'])('automatic reset refreshes the 100%% web slot before resuming %s', async agentKind => {
    const now = Date.now();
    const secondary = { usedPercent: 100, windowMinutes: 10080, resetsAt: now / 1000 + 4 * 86400 };
    let payload: CodexAccountUsagePayload = { accountId: 'account-id', secondary,
      webSnapshot: { accountId: 'account-id', secondary } };
    mocks.codex.mockImplementation(async () => payload);
    let redeemed = false;
    const webReader = createCodexAccountUsageSnapshotReader({
      readCredentials: async () => ({ accessToken: 'token', accountId: 'account-id' }),
      fetchWebUsageSnapshot: async () => ({ accountId: 'account-id', source: 'openai-web', secondary: { ...secondary, usedPercent: redeemed ? 0 : 100 } }),
      recordSnapshot: async webSnapshot => { payload = { ...payload, webSnapshot }; },
      clearSnapshot: async () => {}, readCachedSnapshot: async () => payload, now: () => now, onRefreshError: vi.fn(),
    });
    await webReader({ fresh: true });
    const continueSession = vi.fn(async () => 'resumed' as const);
    let arm!: () => void;
    const armed = new Promise<void>(resolve => { arm = resolve; });
    const waiter = new UsageLimitAutoResume({
      now: () => now, random: () => 0, isEligible: async () => true,
      resolveResetAt: async () => secondary.resetsAt * 1000,
      arm: () => true, isCurrent: () => true, cancel() {}, log() {}, continueSession,
      setTimer: () => { arm(); return 1; }, clearTimer() {},
    });
    waiter.onTurnError('waiting-task', { sdkError: 'rate_limit', message: 'usage limit reached' }, 1);
    await armed;
    const read = async (): Promise<MobileCodexRateLimitsResult> => ({
      account: { email: null, accountId: 'account-id', planType: 'plus' },
      rateLimits: { secondary: { ...secondary, usedPercent: redeemed ? 0 : 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: redeemed ? 0 : 1, credits: [] },
      resetOffer: { idempotencyKey: 'key', validUntil: now + 60_000, expiresAt: secondary.resetsAt },
      autoUse: { accountKey: 'account', settings: { ...DEFAULT_CODEX_RESET_AUTO_USE, enabled: true }, customized: true, lastUsedAt: null },
    });
    const engine = new CodexResetAutoUse({
      scope: () => 'owner', now: () => now, read, authorized: () => true, record: async () => {}, warn: vi.fn(),
      consume: async () => {
        redeemed = true;
        expect((await readAccountUsageLimit(agentKind, 'openai'))?.limited).toBe(true);
        return { outcome: 'reset', rateLimits: null };
      },
      refreshWeb: async () => { await webReader({ fresh: true }); },
      restored: async () => waiter.resumeRestored(async () => (await readAccountUsageLimit(agentKind, 'openai'))?.limited === false),
    });
    await engine.check('openai');
    expect(continueSession).toHaveBeenCalledOnce();
    expect((await readAccountUsageLimit(agentKind, 'openai'))?.limited).toBe(false);
    waiter.dispose();
  });

  const buckets = {
    codex: { limitId: 'codex', primary: { usedPercent: 40, resetsAt: RESET_5H } },
    spark: {
      limitId: 'spark',
      limitName: 'GPT-5.3-Codex-Spark',
      primary: { usedPercent: 100, resetsAt: RESET_WEEK },
    },
  };

  it('only looks at the bucket matching the Codex session model', () => {
    expect(
      codexAccountUsageLimit(
        { appServerBuckets: buckets },
        { agentKind: 'codex', modelId: 'gpt-5.5' },
      ),
    ).toEqual({ limited: false, resetAtMs: null });
    expect(
      codexAccountUsageLimit(
        { appServerBuckets: buckets },
        { agentKind: 'codex', modelId: 'gpt-5.3-codex-spark' },
      ),
    ).toEqual({ limited: true, resetAtMs: RESET_WEEK * 1000 });
  });

  it('reads the ChatGPT web slot for bridge / Pi sessions', () => {
    expect(
      codexAccountUsageLimit(
        {
          appServerBuckets: buckets,
          webSnapshot: { secondary: { usedPercent: 100, resetsAt: RESET_WEEK } },
        },
        { agentKind: 'claude-code', modelId: 'gpt-5.5' },
      ),
    ).toEqual({ limited: true, resetAtMs: RESET_WEEK * 1000 });
    expect(codexAccountUsageLimit({ appServerBuckets: buckets }, { agentKind: 'pi' })).toBeNull();
  });

  it('ignores snapshot-level reached flags (stale or credits depleted) without an exhausted window', () => {
    for (const rateLimitReachedType of ['primary', 'credits_depleted']) {
      expect(
        codexAccountUsageLimit(
          {
            rateLimitReachedType,
            primary: { usedPercent: 100, resetsAt: NOW_SEC - 60 },
            secondary: { usedPercent: 40, resetsAt: RESET_WEEK },
          },
          { agentKind: 'codex' },
        ),
      ).toEqual({ limited: false, resetAtMs: null });
    }
  });

  it('falls back to the top-level snapshot without a bucket table', () => {
    expect(
      codexAccountUsageLimit(
        { primary: { usedPercent: 100, resetsAt: RESET_5H } },
        { agentKind: 'codex' },
      ),
    ).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });
  });
});

describe('claudeAccountUsageLimit', () => {
  it('expires overage at its own plan reset without ignoring another exhausted window', () => {
    const snapshot = {
      fiveHour: { utilization: 92, resetsAt: RESET_5H },
      usingOverage: true,
      representativeClaim: 'five_hour',
    };
    expect(claudeAccountUsageLimit(snapshot, null, RESET_5H * 1000 - 1))
      .toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });
    expect(claudeAccountUsageLimit(snapshot, null, RESET_5H * 1000))
      .toEqual({ limited: false, resetAtMs: null });
    expect(claudeAccountUsageLimit({ ...snapshot, sevenDay: { utilization: 100, resetsAt: RESET_WEEK } }, null, RESET_5H * 1000))
      .toEqual({ limited: true, resetAtMs: RESET_WEEK * 1000 });
  });

  it('treats the rejected headers window as exhausted', () => {
    expect(
      claudeAccountUsageLimit({
        fiveHour: { utilization: 92, resetsAt: RESET_5H },
        sevenDay: { utilization: 40, resetsAt: RESET_WEEK },
        rateLimitStatus: 'rejected',
        representativeClaim: 'five_hour',
      }),
    ).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });
  });

  it('only counts the model-scoped window of the session model', () => {
    const snapshot = {
      fiveHour: { utilization: 10, resetsAt: RESET_5H },
      scoped: [{ utilization: 100, resetsAt: RESET_WEEK, modelDisplayName: 'Opus' }],
    };
    expect(claudeAccountUsageLimit(snapshot, 'claude-opus-5-5')).toEqual({
      limited: true,
      resetAtMs: RESET_WEEK * 1000,
    });
    expect(claudeAccountUsageLimit(snapshot, 'claude-sonnet-5')?.limited).toBe(false);
  });

  it('gives no reset time when an exhausted window lacks one instead of borrowing another window', () => {
    expect(
      claudeAccountUsageLimit({
        fiveHour: { utilization: 20, resetsAt: RESET_5H },
        sevenDay: { utilization: 100, resetsAt: null },
      }),
    ).toEqual({ limited: true, resetAtMs: null });
  });

  it('ignores windows whose reset already passed (the snapshot predates the rollover)', () => {
    expect(
      claudeAccountUsageLimit({
        fiveHour: { utilization: 100, resetsAt: NOW_SEC - 60 },
        sevenDay: { utilization: 40, resetsAt: RESET_WEEK },
      }),
    ).toEqual({ limited: false, resetAtMs: null });
  });
});

describe('xaiAccountUsageLimit', () => {
  it('reads the weekly window', () => {
    expect(
      xaiAccountUsageLimit({
        creditUsagePercent: 100,
        resetsAt: RESET_WEEK,
        updatedAt: Date.now(),
      }),
    ).toEqual({ limited: true, resetAtMs: RESET_WEEK * 1000 });
    expect(xaiAccountUsageLimit({ planLabel: 'SuperGrok' })).toBeNull();
  });

  it('ignores a cached snapshot past its freshness window', () => {
    expect(
      xaiAccountUsageLimit({
        creditUsagePercent: 100,
        resetsAt: RESET_WEEK,
        updatedAt: Date.now() - 2 * 60 * 60 * 1000,
      }),
    ).toBeNull();
  });
});

describe('subscriptionFamilyOf / readAccountUsageLimit', () => {
  it('maps a provider to its subscription family, independent of the agent', () => {
    mocks.providers = [
      { id: 'openai', auth: {} },
      { id: 'anthropic', auth: {} },
      { id: 'xai', auth: {} },
      { id: 'codex-work', auth: { native: 'codex' } },
      { id: 'kimi-coding', auth: {} },
    ];
    expect(subscriptionFamilyOf('claude-code', 'openai')).toBe('codex');
    expect(subscriptionFamilyOf('pi', 'openai')).toBe('codex');
    expect(subscriptionFamilyOf('claude-code', 'anthropic')).toBe('claude');
    expect(subscriptionFamilyOf('pi', 'xai')).toBe('xai');
    expect(subscriptionFamilyOf('codex', 'codex-work')).toBe('codex');
    expect(subscriptionFamilyOf('claude-code', 'kimi-coding')).toBeNull();
    expect(subscriptionFamilyOf('codex', null)).toBe('codex');
    expect(subscriptionFamilyOf('claude-code', null)).toBeNull();
  });

  it('returns undefined for non-subscription providers so callers can use another source', async () => {
    mocks.providers = [{ id: 'kimi-coding', auth: {} }];
    await expect(readAccountUsageLimit('claude-code', 'kimi-coding')).resolves.toBeUndefined();
    expect(mocks.codex).not.toHaveBeenCalled();
  });

  it('reads the ChatGPT snapshot of the session provider', async () => {
    mocks.providers = [{ id: 'codex-work', auth: { native: 'codex' } }];
    mocks.codex.mockResolvedValue({ primary: { usedPercent: 100, resetsAt: RESET_5H } });
    await expect(readAccountUsageLimit('codex', 'codex-work', 'gpt-5.5')).resolves.toEqual({
      limited: true,
      resetAtMs: RESET_5H * 1000,
    });
    expect(mocks.codex).toHaveBeenCalledWith('codex-work');
  });

  it('reads independent SuperGrok accounts through the account reader', async () => {
    mocks.providers = [{ id: 'xai-2', auth: { native: 'xai' } }];
    mocks.accountUsage.mockResolvedValue({
      creditUsagePercent: 100,
      resetsAt: RESET_WEEK,
      updatedAt: Date.now(),
    });
    await expect(readAccountUsageLimit('pi', 'xai-2')).resolves.toEqual({
      limited: true,
      resetAtMs: RESET_WEEK * 1000,
    });
    expect(mocks.xai).not.toHaveBeenCalled();
  });

  it('recognizes created subscription providers and resolves remote/pool limits for them', async () => {
    mocks.providers = [
      { id: 'anthropic-sub-a1b2c3d4', auth: {}, subscriptionPool: 'anthropic' },
      { id: 'openai-sub-12345678', auth: {}, subscriptionPool: 'openai' },
    ];
    expect(subscriptionFamilyOf('claude-code', 'anthropic-sub-a1b2c3d4')).toBe('claude');
    expect(subscriptionFamilyOf('codex', 'openai-sub-12345678')).toBe('codex');
    expect(subscriptionFamilyOf('pi', 'openai-sub-12345678')).toBe('codex');

    expect(subscriptionPoolAccountUsageLimit('claude', {
      claudeUsage: { fiveHour: { utilization: 100, resetsAt: RESET_5H }, updatedAt: Date.now() },
    }, { agentKind: 'claude-code' })).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });
    expect(subscriptionPoolAccountUsageLimit('codex', {
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            limitName: null,
            updatedAt: Date.now(),
            primary: { usedPercent: 100, windowMinutes: 300, resetsAt: RESET_5H },
            secondary: null,
          },
        },
        webSnapshot: null,
      },
    }, { agentKind: 'pi', modelId: 'chatgpt/gpt-5.4' })).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });

    const remoteClaude = await readRemoteAccountUsageLimit(
      {
        deviceId: 'host-1',
        providerId: 'anthropic-sub-a1b2c3d4',
        family: 'claude',
        agentKind: 'claude-code',
        sdkSessionId: 'sdk-created',
      },
      async (_deviceId, channel, args) => ({
        ok: true,
        result: await readLegacySubscriptionQuota(
          async () => null,
          channel,
          args,
          async () => ({ claudeUsage: { fiveHour: { utilization: 100, resetsAt: RESET_5H }, updatedAt: Date.now() } }),
        ),
      }),
    );
    expect(remoteClaude).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });

    const remoteCodexFirstTurn = await readRemoteAccountUsageLimit(
      {
        deviceId: 'host-1',
        providerId: 'openai-sub-12345678',
        family: 'codex',
        agentKind: 'pi',
        modelId: 'chatgpt/gpt-5.4',
        sdkSessionId: null,
      },
      async (_deviceId, channel, args) => ({
        ok: true,
        result: await readLegacySubscriptionQuota(
          async (_provider, id) => id === 'openai-sub-12345678'
            ? {
                codexUsage: {
                  appServerBuckets: {
                    codex: {
                      limitId: 'codex',
                      limitName: null,
                      updatedAt: Date.now(),
                      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: RESET_5H },
                      secondary: null,
                    },
                  },
                  webSnapshot: null,
                },
              }
            : null,
          channel,
          args,
        ),
      }),
    );
    expect(remoteCodexFirstTurn).toEqual({ limited: true, resetAtMs: RESET_5H * 1000 });
  });
});
