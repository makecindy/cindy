import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileWorktreeDetectCwdResult } from '@/device-link/mobileMakerTransport';
import { worktreeBranchGroups } from '@/session/worktreeBranchGroups';
import { parseReleasedMobileWorktreeCreateResult } from './releasedMobileWorktreeCreateParser';
import {
  WORKTREE_PROBE_MAX_RETRIES,
  applyWorktreePreferenceOnHost,
  buildWorktreeCreateRequest,
  canSelectOnDemandWorktree,
  classifyWorktreePreferenceSeed,
  createWorktreeProbeRetryTracker,
  fallbackWorktreeName,
  formatWorktreeCreateFailure,
  initialWorktreeProbeEligibility,
  isExactRemoteSessionClaimed,
  isValidWorktreeBranchPreferenceSnapshot,
  isWorktreeChannelNotAllowedError,
  nextWorktreeProbeRetryMs,
  normalizeSuggestedWorktreeName,
  parseWorktreeCreateResult,
  probeExactRemoteSessionClaim,
  resolveWorktreeEligibility,
  seedWorktreeEnabled,
  shouldBlockNewSessionCreateForWorktree,
  shouldAcceptWorktreeBranchListResult,
  shouldShowWorktreeToggle,
  worktreeEligibilityForTarget,
  worktreeEligibilityCaptionKey,
  worktreeEligibilityFromError,
  worktreeSourceBranchFromPreference,
  worktreeSourceBranchForTarget,
  settleWorktreeEligibilityForDisplay,
  settleWorktreeSourceBranchForDisplay,
  type NewSessionWorktreeEligibility,
  type NewSessionWorktreeSettledEligibility,
} from '@/session/newSessionWorktree';

const DETECT_OK: MobileWorktreeDetectCwdResult = {
  isGitRepo: true,
  isInsideWorktree: false,
  gitInstalled: true,
  currentBranch: 'feature/x',
  repoRoot: '/repo/root',
  supportsRecoveryKeyDiscard: true,
};

describe('resolveWorktreeEligibility', () => {
  it('git 未安装 → ineligible gitMissing(优先于其它判定)', () => {
    expect(resolveWorktreeEligibility(
      { ...DETECT_OK, gitInstalled: false, isGitRepo: false },
      '/repo/app',
    )).toEqual({ status: 'ineligible', reason: 'gitMissing' });
  });

  it('非 git 仓库 → ineligible notGitRepo', () => {
    expect(resolveWorktreeEligibility(
      { ...DETECT_OK, isGitRepo: false },
      '/repo/app',
    )).toEqual({ status: 'ineligible', reason: 'notGitRepo' });
  });

  it('已在 worktree 内 → ineligible alreadyInWorktree(禁止嵌套)', () => {
    expect(resolveWorktreeEligibility(
      { ...DETECT_OK, isInsideWorktree: true },
      '/repo/app',
    )).toEqual({ status: 'ineligible', reason: 'alreadyInWorktree' });
  });

  it('资格通过:baseRepo 取 repoRoot、sourceBranch 取当前分支', () => {
    expect(resolveWorktreeEligibility(DETECT_OK, '/repo/app')).toEqual({
      status: 'eligible',
      baseRepo: '/repo/root',
      sourceBranch: 'feature/x',
    });
  });

  it('repoRoot 缺失回落 workingDir;detached HEAD 回落 HEAD(不猜 main)', () => {
    expect(resolveWorktreeEligibility(
      { ...DETECT_OK, repoRoot: undefined, currentBranch: undefined },
      '/repo/app',
    )).toEqual({ status: 'eligible', baseRepo: '/repo/app', sourceBranch: 'HEAD' });
    expect(resolveWorktreeEligibility(
      { ...DETECT_OK, repoRoot: '  ', currentBranch: '' },
      '/repo/app',
    )).toEqual({ status: 'eligible', baseRepo: '/repo/app', sourceBranch: 'HEAD' });
  });

  it('旧 Desktop 省略 recoveryKey discard 能力时，在创建副作用前 fail closed', () => {
    const { supportsRecoveryKeyDiscard: _ignored, ...legacyResult } = DETECT_OK;
    expect(resolveWorktreeEligibility(legacyResult, '/repo/app')).toEqual({
      status: 'unsupported',
    });
  });
});

describe('worktreeEligibilityForTarget', () => {
  const snapshot = {
    target: { deviceId: 'dev-a', workingDir: '/repo/a', probeGeneration: '1\u00002' },
    eligibility: {
      status: 'eligible' as const,
      baseRepo: '/repo/a',
      sourceBranch: 'feature/a',
    },
  };

  it('只向同设备 + 同 cwd + 同探测代次暴露探测结果', () => {
    expect(worktreeEligibilityForTarget(snapshot, {
      deviceId: 'dev-a',
      workingDir: ' /repo/a ',
      probeGeneration: '1\u00002',
    })).toEqual(snapshot.eligibility);
  });

  it('切项目或设备后的首帧同步回落 probing,不等待 effect 重置', () => {
    expect(worktreeEligibilityForTarget(snapshot, {
      deviceId: 'dev-a',
      workingDir: '/repo/b',
      probeGeneration: '1\u00002',
    })).toEqual({ status: 'probing' });
    expect(worktreeEligibilityForTarget(snapshot, {
      deviceId: 'dev-b',
      workingDir: '/repo/a',
      probeGeneration: '1\u00002',
    })).toEqual({ status: 'probing' });
  });

  it('同设备和目录重连重探时首帧同步回落 probing', () => {
    expect(worktreeEligibilityForTarget(snapshot, {
      deviceId: 'dev-a',
      workingDir: '/repo/a',
      probeGeneration: '2\u00002',
    })).toEqual({ status: 'probing' });
    expect(worktreeEligibilityForTarget(snapshot, {
      deviceId: 'dev-a',
      workingDir: '/repo/a',
      probeGeneration: '1\u00003',
    })).toEqual({ status: 'probing' });
  });
});

describe('worktreeSourceBranchForTarget', () => {
  const eligible: NewSessionWorktreeEligibility = {
    status: 'eligible',
    baseRepo: '/repo/a',
    sourceBranch: 'main',
  };
  const selected = {
    target: { deviceId: 'dev-a', workingDir: '/repo/a' },
    sourceBranch: 'feature/mobile',
  };

  it('同目标的显式选择优先，且与 worktree checkbox 状态无关', () => {
    expect(worktreeSourceBranchForTarget(
      selected,
      { deviceId: 'dev-a', workingDir: ' /repo/a ' },
      eligible,
    )).toBe('feature/mobile');
  });

  it('切设备或目录后同步回落新目标当前分支，不泄漏上一仓库选择', () => {
    expect(worktreeSourceBranchForTarget(
      selected,
      { deviceId: 'dev-b', workingDir: '/repo/a' },
      { ...eligible, sourceBranch: 'release' },
    )).toBe('release');
    expect(worktreeSourceBranchForTarget(
      selected,
      { deviceId: 'dev-a', workingDir: '/repo/b' },
      { ...eligible, baseRepo: '/repo/b', sourceBranch: 'develop' },
    )).toBe('develop');
  });

  it('资格未就绪时 fail closed 到 HEAD', () => {
    expect(worktreeSourceBranchForTarget(
      selected,
      { deviceId: 'dev-b', workingDir: '/repo/b' },
      { status: 'probing' },
    )).toBe('HEAD');
  });
});

describe('worktreeSourceBranchFromPreference', () => {
  const eligible: NewSessionWorktreeEligibility = {
    status: 'eligible',
    baseRepo: '/repo/a',
    sourceBranch: 'main',
  };

  it('uses only the current repo authoritative snapshot', () => {
    const snapshot = {
      baseRepo: '/repo/a',
      sourceBranch: 'feature/host',
      revision: 7,
    };
    expect(isValidWorktreeBranchPreferenceSnapshot(snapshot, '/repo/a')).toBe(true);
    expect(worktreeSourceBranchFromPreference(snapshot, eligible)).toBe('feature/host');
  });

  it('GET null, wrong-repo, and malformed snapshots fall back to detect-cwd instead of stale selection', () => {
    expect(worktreeSourceBranchFromPreference(null, eligible)).toBe('main');
    expect(worktreeSourceBranchFromPreference({
      baseRepo: '/repo/other',
      sourceBranch: 'stale',
      revision: 8,
    }, eligible)).toBe('main');
    expect(worktreeSourceBranchFromPreference({
      baseRepo: '/repo/a',
      sourceBranch: '',
      revision: 8,
    }, eligible)).toBe('main');
    expect(isValidWorktreeBranchPreferenceSnapshot({
      baseRepo: '/repo/a',
      sourceBranch: 'feature/x',
      revision: -1,
    }, '/repo/a')).toBe(false);
  });
});

describe('isExactRemoteSessionClaimed', () => {
  it.each(['active', 'archived', 'deleted'] as const)('distinguishes %s from absence without allowing ID reuse', async (status) => {
    const getSession = async () => ({ id: 'session-1', status });
    await expect(probeExactRemoteSessionClaim('session-1', getSession))
      .resolves.toBe(status === 'deleted' ? 'deleted' : 'claimed');
    await expect(isExactRemoteSessionClaimed('session-1', getSession)).resolves.toBe(true);
  });
  it('accepts only the exact pre-generated id', async () => {
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => ({ id: 'session-1' })),
    )).resolves.toBe(true);
  });

  it('propagates timeout/offline so recovery retains the ledger and never discards blindly', async () => {
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => {
        throw new Error('INVOKE_TIMEOUT');
      }),
    )).rejects.toThrow('INVOKE_TIMEOUT');
  });

  it('treats explicit NOT_FOUND as unclaimed but rejects malformed or wrong-id ownership replies', async () => {
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => { throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' }); }),
    )).resolves.toBe(false);
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
    )).resolves.toBe(false);
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => {
        throw new Error('Error invoking remote method: Error: [NOT_FOUND] missing');
      }),
    )).resolves.toBe(false);
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'local-db:sessions:get': Error: [NOT_FOUND] missing",
        );
      }),
    )).resolves.toBe(false);
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => null),
    )).rejects.toThrow('Invalid remote session ownership response');
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => undefined),
    )).rejects.toThrow('Invalid remote session ownership response');
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => ({})),
    )).rejects.toThrow('Invalid remote session ownership response');
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => ({ id: 'session-2' })),
    )).rejects.toThrow('Invalid remote session ownership response');
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => { throw new Error('request text happened to contain NOT_FOUND'); }),
    )).rejects.toThrow('request text happened to contain NOT_FOUND');
    await expect(isExactRemoteSessionClaimed(
      'session-1',
      vi.fn(async () => {
        throw new Error('proxy context: Error: [NOT_FOUND] incidental');
      }),
    )).rejects.toThrow('proxy context: Error: [NOT_FOUND] incidental');
  });

  it.each([
    new Error("[NOT_FOUND] no local IPC handler for channel 'local-db:sessions:patch-meta'"),
    new Error('Error invoking remote method: Error: [NOT_FOUND] handler not registered yet'),
  ])('does not treat a missing IPC handler as an absent session', async (error) => {
    await expect(isExactRemoteSessionClaimed('s1', async () => { throw error; }))
      .rejects.toBe(error);
  });
});

describe('shouldAcceptWorktreeBranchListResult', () => {
  const targetA = { deviceId: 'dev-a', workingDir: '/repo/a' };

  it('只接受当前序号、当前设备与当前 cwd 的列表回包', () => {
    expect(shouldAcceptWorktreeBranchListResult({
      requestSeq: 2,
      latestSeq: 2,
      requestTarget: targetA,
      latestTarget: { deviceId: 'dev-a', workingDir: ' /repo/a ' },
    })).toBe(true);
    expect(shouldAcceptWorktreeBranchListResult({
      requestSeq: 1,
      latestSeq: 2,
      requestTarget: targetA,
      latestTarget: targetA,
    })).toBe(false);
    expect(shouldAcceptWorktreeBranchListResult({
      requestSeq: 2,
      latestSeq: 2,
      requestTarget: targetA,
      latestTarget: { deviceId: 'dev-b', workingDir: '/repo/a' },
    })).toBe(false);
    expect(shouldAcceptWorktreeBranchListResult({
      requestSeq: 2,
      latestSeq: 2,
      requestTarget: targetA,
      latestTarget: { deviceId: 'dev-a', workingDir: '/repo/b' },
    })).toBe(false);
  });
});

describe('worktreeEligibilityFromError', () => {
  it('CHANNEL_NOT_ALLOWED(老被控端)→ unsupported(由 UI 按镜像状态决定隐藏或退出入口)', () => {
    expect(worktreeEligibilityFromError(
      Object.assign(new Error("channel 'worktree:detect-cwd' not allowed remotely"), {
        code: 'CHANNEL_NOT_ALLOWED',
      }),
    )).toEqual({ status: 'unsupported' });
    expect(worktreeEligibilityFromError(
      Object.assign(new Error('remote rejected'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
    )).toEqual({ status: 'unsupported' });
    expect(worktreeEligibilityFromError('IPC_ERROR CHANNEL_NOT_ALLOWED'))
      .toEqual({ status: 'unsupported' });
  });

  it('断连/超时→ recovering，由页面自动重试', () => {
    expect(worktreeEligibilityFromError(new Error('INVOKE_TIMEOUT')))
      .toEqual({ status: 'recovering' });
    expect(worktreeEligibilityFromError(
      Object.assign(new Error('target offline'), { code: 'DEVICE_OFFLINE' }),
    )).toEqual({ status: 'recovering' });
    expect(worktreeEligibilityFromError(
      Object.assign(new Error('circuit open'), { code: 'DEVICE_UNRESPONSIVE' }),
    )).toEqual({ status: 'recovering' });
  });

  it('未知非瞬时错误→ detect-failed(行保留、开关禁用)', () => {
    expect(worktreeEligibilityFromError(undefined)).toEqual({ status: 'detect-failed' });
  });

  it('only explicit channel-not-allowed errors qualify for compatibility fallback', () => {
    expect(isWorktreeChannelNotAllowedError(
      Object.assign(new Error('remote rejected'), { code: 'CHANNEL_NOT_ALLOWED' }),
    )).toBe(true);
    expect(isWorktreeChannelNotAllowedError(new Error('INVOKE_TIMEOUT'))).toBe(false);
    expect(isWorktreeChannelNotAllowedError(new Error('socket closed'))).toBe(false);
  });
});

describe('initialWorktreeProbeEligibility(#4046 完全断网时探测起始态)', () => {
  it('设备 + 目录都已选但链路不在 online → recovering(自动重试文案,不停在检测中)', () => {
    expect(initialWorktreeProbeEligibility({ hasDevice: true, hasWorkingDir: true, online: false }))
      .toEqual({ status: 'recovering' });
  });

  it('设备或目录未选全 → probing(探测尚未开始,不把输入未完整误报成网络错误)', () => {
    expect(initialWorktreeProbeEligibility({ hasDevice: false, hasWorkingDir: true, online: false }))
      .toEqual({ status: 'probing' });
    expect(initialWorktreeProbeEligibility({ hasDevice: true, hasWorkingDir: false, online: false }))
      .toEqual({ status: 'probing' });
    expect(initialWorktreeProbeEligibility({ hasDevice: false, hasWorkingDir: false, online: true }))
      .toEqual({ status: 'probing' });
  });

  it('三者齐备 → probing,由后续请求结果 / 抛错归并覆盖', () => {
    expect(initialWorktreeProbeEligibility({ hasDevice: true, hasWorkingDir: true, online: true }))
      .toEqual({ status: 'probing' });
  });

  it('recovering 起始态与探测抛错的 recovering 走同一文案,且创建门禁保持 fail-closed', () => {
    const offline = initialWorktreeProbeEligibility({ hasDevice: true, hasWorkingDir: true, online: false });
    expect(worktreeEligibilityCaptionKey(offline)).toBe('session.new.worktreeRecovering');
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true,
      enabled: true,
      eligibility: offline,
      preferenceSaving: false,
    })).toBe(true);
  });
});

describe('worktree 探测定时重试(退避 / 上限 / 前台门控)', () => {
  const RETRY_DELAYS = [1500, 3000, 6000, 12_000, 12_000, 12_000];

  it('nextWorktreeProbeRetryMs:1.5s 起按 2 倍退避到 12s 封顶;满 6 次或页面不活跃 → null', () => {
    expect(WORKTREE_PROBE_MAX_RETRIES).toBe(6);
    expect(nextWorktreeProbeRetryMs(0, true)).toBe(1500);
    expect(nextWorktreeProbeRetryMs(2, true)).toBe(6000);
    expect(nextWorktreeProbeRetryMs(6, true)).toBeNull();
    expect(nextWorktreeProbeRetryMs(0, false)).toBeNull();
    expect([0, 1, 2, 3, 4, 5, 6, 50].map((attempt) => nextWorktreeProbeRetryMs(attempt, true)))
      .toEqual([...RETRY_DELAYS, null, null]);
    expect([0, 2, 6].map((attempt) => nextWorktreeProbeRetryMs(attempt, false)))
      .toEqual([null, null, null]);
  });

  describe('createWorktreeProbeRetryTracker', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function mountTracker(active = true, shouldRetry?: () => boolean) {
      const host = { active };
      const onRetry = vi.fn();
      const tracker = createWorktreeProbeRetryTracker({
        isActive: () => host.active,
        ...(shouldRetry ? { shouldRetry } : {}),
        onRetry,
      });
      const probe = (key: string | null, outcome: 'failed' | 'succeeded' | 'in-flight' = 'failed') => {
        tracker.sync(key);
        tracker.begin();
        if (outcome === 'failed') tracker.failed();
        if (outcome === 'succeeded') tracker.succeeded();
        if (outcome !== 'in-flight') tracker.dispose();
      };
      return { host, onRetry, probe, tracker };
    }

    it('连续失败按 1.5s / 3s / 6s / 12s / 12s / 12s 重试,共 6 次后不再排定时器', async () => {
      const { onRetry, probe, tracker } = mountTracker();
      for (const [index, delay] of RETRY_DELAYS.entries()) {
        probe('dev-a', 'in-flight');
        tracker.failed();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(onRetry).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(onRetry).toHaveBeenCalledTimes(index + 1);
        tracker.dispose();
      }
      probe('dev-a');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(onRetry).toHaveBeenCalledTimes(6);
    });

    it('页面不活跃时失败不排定时器;回到活跃后 resume 只补发一次', async () => {
      const { host, onRetry, probe, tracker } = mountTracker(false);
      probe('dev-a');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(onRetry).not.toHaveBeenCalled();
      expect(tracker.resume()).toBe(false);
      host.active = true;
      expect(tracker.resume()).toBe(true);
      expect(tracker.resume()).toBe(false);
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('定时器在页面不活跃期间到点则跳过本次重试,回到活跃再补一次', async () => {
      const { host, onRetry, probe, tracker } = mountTracker();
      probe('dev-a', 'in-flight');
      tracker.failed();
      host.active = false;
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(onRetry).not.toHaveBeenCalled();
      host.active = true;
      expect(tracker.resume()).toBe(true);
      expect(onRetry).toHaveBeenCalledTimes(1);
      tracker.dispose();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('退避额度按探测目标计数:换目标后从 1.5s 重新开始,同一目标继续退避', async () => {
      const { onRetry, probe, tracker } = mountTracker();
      for (const delay of [1500, 3000]) {
        probe('dev-a', 'in-flight');
        tracker.failed();
        await vi.advanceTimersByTimeAsync(delay);
        tracker.dispose();
      }
      expect(onRetry).toHaveBeenCalledTimes(2);
      probe('dev-b', 'in-flight');
      tracker.failed();
      await vi.advanceTimersByTimeAsync(1499);
      expect(onRetry).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(onRetry).toHaveBeenCalledTimes(3);
      tracker.dispose();
      probe('dev-b', 'in-flight');
      tracker.failed();
      await vi.advanceTimersByTimeAsync(2999);
      expect(onRetry).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(onRetry).toHaveBeenCalledTimes(4);
    });

    it('探测成功即结束本次重试序列,之后的失败重新从 1.5s 开始', async () => {
      const { onRetry, probe, tracker } = mountTracker();
      for (const delay of [1500, 3000]) {
        probe('dev-a', 'in-flight');
        tracker.failed();
        await vi.advanceTimersByTimeAsync(delay);
        tracker.dispose();
      }
      probe('dev-a', 'succeeded');
      probe('dev-a', 'in-flight');
      tracker.failed();
      await vi.advanceTimersByTimeAsync(1499);
      expect(onRetry).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(onRetry).toHaveBeenCalledTimes(3);
    });

    it('到达上限后每次回到活跃只补探一次,期间不再排定时器', async () => {
      const { host, onRetry, probe, tracker } = mountTracker();
      for (const delay of RETRY_DELAYS) {
        probe('dev-a', 'in-flight');
        tracker.failed();
        await vi.advanceTimersByTimeAsync(delay);
        tracker.dispose();
      }
      probe('dev-a');
      for (const count of [7, 8, 9]) {
        host.active = false;
        expect(tracker.resume()).toBe(false);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(onRetry).toHaveBeenCalledTimes(count - 1);
        host.active = true;
        expect(tracker.resume()).toBe(true);
        expect(onRetry).toHaveBeenCalledTimes(count);
        probe('dev-a');
      }
    });

    it('被取消的定时重试不消耗退避额度:次数在定时器真正触发时才累加', async () => {
      const { onRetry, probe, tracker } = mountTracker();
      probe('dev-a', 'in-flight');
      tracker.failed();
      await vi.advanceTimersByTimeAsync(1000);
      tracker.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onRetry).not.toHaveBeenCalled();
      probe('dev-a', 'in-flight');
      tracker.failed();
      await vi.advanceTimersByTimeAsync(1499);
      expect(onRetry).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('shouldRetry 在定时器触发时与恢复时都复核:已经不需要重试就不再补发', async () => {
      let needed = true;
      const { host, onRetry, probe, tracker } = mountTracker(true, () => needed);
      probe('dev-a', 'in-flight');
      tracker.failed();
      needed = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onRetry).not.toHaveBeenCalled();
      needed = true;
      host.active = false;
      probe('dev-a');
      host.active = true;
      needed = false;
      expect(tracker.resume()).toBe(false);
      expect(onRetry).not.toHaveBeenCalled();
      needed = true;
      expect(tracker.resume()).toBe(false);
      expect(onRetry).not.toHaveBeenCalled();
    });

    it('没有在途探测时 failed() 不排定时器;sync 到无目标会清掉上一目标留下的待重试状态', async () => {
      const { host, onRetry, probe, tracker } = mountTracker(false);
      tracker.failed();
      probe('dev-a');
      tracker.sync(null);
      host.active = true;
      expect(tracker.resume()).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onRetry).not.toHaveBeenCalled();
    });
  });
});

describe('on-demand worktree selection', () => {
  const eligibility = { status: 'eligible' as const, baseRepo: '/project', sourceBranch: 'main' };

  it('offers the mode only for eligible local engines on an updated Host', () => {
    expect(canSelectOnDemandWorktree(eligibility, true, false)).toBe(true);
    expect(canSelectOnDemandWorktree(eligibility, undefined, false)).toBe(false);
    expect(canSelectOnDemandWorktree(eligibility, true, true)).toBe(false);
    expect(canSelectOnDemandWorktree({ status: 'probing' }, true, false)).toBe(false);
    expect(canSelectOnDemandWorktree({ status: 'ineligible', reason: 'alreadyInWorktree' }, true, false)).toBe(false);
  });

  it('keeps the selected branch and uses immediate isolation for remote engines or plugins', () => {
    const props = { sessionId: 's', eligibility, sourceBranch: 'release', suggestedName: 'topic', recoveryKey: 'k' };
    const eager = buildWorktreeCreateRequest(props);
    expect(buildWorktreeCreateRequest({ ...props, ...onDemandWorktreeRequest(true, 'acp') })).toEqual(eager);
    expect(buildWorktreeCreateRequest({ ...props, ...onDemandWorktreeRequest(true, 'pi', 'other') })).toEqual(eager);
    expect(buildWorktreeCreateRequest({ ...props, ...onDemandWorktreeRequest(true, 'cc') })).toEqual({
      ...eager, sourceBranch: 'release', agentKind: 'claude-code', onDemand: true,
    });
  });
});

describe('seedWorktreeEnabled', () => {
  it('只接受工作端明确 boolean;缺字段/异常形状不覆盖当前镜像', () => {
    expect(seedWorktreeEnabled({ worktreeEnabled: true })).toBe(true);
    expect(seedWorktreeEnabled({ worktreeEnabled: false })).toBe(false);
    expect(seedWorktreeEnabled({})).toBeNull();
    expect(seedWorktreeEnabled(null)).toBeNull();
    expect(seedWorktreeEnabled(undefined)).toBeNull();
    expect(seedWorktreeEnabled({ worktreeEnabled: 1 as unknown as boolean })).toBeNull();
  });
});

describe('classifyWorktreePreferenceSeed', () => {
  it('separates explicit booleans, temporarily missing cache fields, and malformed values', () => {
    expect(classifyWorktreePreferenceSeed({ worktreeEnabled: true })).toEqual({
      status: 'ready', enabled: true,
    });
    expect(classifyWorktreePreferenceSeed({ worktreeEnabled: false })).toEqual({
      status: 'ready', enabled: false,
    });
    expect(classifyWorktreePreferenceSeed(null)).toEqual({ status: 'invalid' });
    expect(classifyWorktreePreferenceSeed({})).toEqual({ status: 'missing' });
    expect(classifyWorktreePreferenceSeed({ worktreeEnabled: 1 })).toEqual({ status: 'invalid' });
    expect(classifyWorktreePreferenceSeed('bad')).toEqual({ status: 'invalid' });
  });
});

describe('applyWorktreePreferenceOnHost', () => {
  it('工作端接受后等待权威回声，不自行更新手机镜像', async () => {
    const order: string[] = [];
    await expect(applyWorktreePreferenceOnHost({
      enabled: true,
      apply: vi.fn(async () => {
        order.push('host');
      }),
      mirror: vi.fn(() => {
        order.push('mobile-mirror');
      }),
    })).resolves.toBe('accepted');
    expect(order).toEqual(['host']);
  });

  it('工作端写入失败时不改手机镜像', async () => {
    const mirror = vi.fn();
    await expect(applyWorktreePreferenceOnHost({
      enabled: true,
      apply: vi.fn(async () => {
        throw new Error('offline');
      }),
      mirror,
    })).rejects.toThrow('offline');
    expect(mirror).not.toHaveBeenCalled();
  });

  it('unsupported 老端允许用户显式关闭旧 ON 镜像，但瞬时失败与开启操作不本地降级', async () => {
    const channelNotAllowed = Object.assign(new Error('channel not allowed'), {
      code: 'CHANNEL_NOT_ALLOWED',
    });
    const mirror = vi.fn();
    await expect(applyWorktreePreferenceOnHost({
      enabled: false,
      apply: vi.fn(async () => { throw channelNotAllowed; }),
      mirror,
      allowUnsupportedDisableFallback: true,
    })).resolves.toBe('compatibility-mirrored');
    expect(mirror).toHaveBeenCalledWith(false);

    mirror.mockClear();
    await expect(applyWorktreePreferenceOnHost({
      enabled: false,
      apply: vi.fn(async () => { throw new Error('offline'); }),
      mirror,
      allowUnsupportedDisableFallback: true,
    })).rejects.toThrow('offline');
    expect(mirror).not.toHaveBeenCalled();

    await expect(applyWorktreePreferenceOnHost({
      enabled: true,
      apply: vi.fn(async () => { throw channelNotAllowed; }),
      mirror,
      allowUnsupportedDisableFallback: true,
    })).rejects.toThrow('channel not allowed');
    expect(mirror).not.toHaveBeenCalled();
  });
});

describe('shouldShowWorktreeToggle / caption key', () => {
  const eligible: NewSessionWorktreeEligibility = {
    status: 'eligible', baseRepo: '/repo', sourceBranch: 'main',
  };

  const show = (
    eligibility: NewSessionWorktreeEligibility,
    enabled: boolean,
    settled: NewSessionWorktreeSettledEligibility | null = eligibility.status === 'eligible'
      || eligibility.status === 'ineligible'
      || eligibility.status === 'unsupported'
      ? eligibility
      : null,
    workspace: { workspaceKind: 'project' | 'dialogue'; workingDir: string } = {
      workspaceKind: 'project',
      workingDir: '/repo',
    },
  ) => shouldShowWorktreeToggle({ ...workspace, eligibility, settled, enabled });

  it('project + 已选目录且确认可用才显示；unsupported 仅在旧 ON 镜像需要退出入口时显示', () => {
    expect(show(eligible, false)).toBe(true);
    expect(show(eligible, true, eligible, { workspaceKind: 'dialogue', workingDir: '/repo' })).toBe(false);
    expect(show(eligible, true, eligible, { workspaceKind: 'project', workingDir: '  ' })).toBe(false);
    expect(show({ status: 'unsupported' }, false)).toBe(false);
    expect(show({ status: 'unsupported' }, true)).toBe(true);
  });

  it('首次探测中不显示开关行，勾选记忆为 ON 也一样(2026-10-11 裁决)', () => {
    expect(show({ status: 'probing' }, false)).toBe(false);
    expect(show({ status: 'probing' }, true)).toBe(false);
  });

  it('同目标重探沿用上次定论：已显示的开关行不因重连闪掉', () => {
    expect(show({ status: 'probing' }, false, eligible)).toBe(true);
    expect(show({ status: 'recovering' }, false, eligible)).toBe(true);
    expect(show({ status: 'probing' }, true, { status: 'ineligible', reason: 'notGitRepo' })).toBe(false);
  });

  it('已勾选时实时恢复中 / 探测失败优先于沿用的旧 ineligible：创建被拦就必须露出关闭入口', () => {
    const notGit: NewSessionWorktreeSettledEligibility = { status: 'ineligible', reason: 'notGitRepo' };
    for (const live of [{ status: 'recovering' }, { status: 'detect-failed' }] as const) {
      expect(shouldBlockNewSessionCreateForWorktree({
        applicable: true, enabled: true, eligibility: live, preferenceSaving: false,
      })).toBe(true);
      expect(show(live, true, notGit)).toBe(true);
      expect(show(live, false, notGit)).toBe(false);
    }
  });

  it('确认不合格(ineligible)时开关行隐藏,即使记忆为 ON(2026-08-07 裁决)', () => {
    for (const reason of ['gitMissing', 'notGitRepo', 'alreadyInWorktree'] as const) {
      expect(show({ status: 'ineligible', reason }, true)).toBe(false);
      expect(show({ status: 'ineligible', reason }, false)).toBe(false);
    }
    expect(show({ status: 'detect-failed' }, true)).toBe(true);
    expect(show({ status: 'recovering' }, true)).toBe(true);
    expect(show({ status: 'detect-failed' }, false)).toBe(false);
    expect(show({ status: 'recovering' }, false)).toBe(false);
  });

  it('settleWorktreeEligibilityForDisplay:有定论即更新，探测中只沿用同设备 + 目录的旧定论', () => {
    const target = { deviceId: 'd1', workingDir: '/repo' };
    const settled = settleWorktreeEligibilityForDisplay(eligible, target, null);
    expect(settled).toEqual({ target, eligibility: eligible });
    expect(settleWorktreeEligibilityForDisplay({ status: 'probing' }, target, settled)).toBe(settled);
    expect(settleWorktreeEligibilityForDisplay({ status: 'detect-failed' }, target, settled)).toBe(settled);
    expect(settleWorktreeEligibilityForDisplay({ status: 'probing' }, { deviceId: 'd1', workingDir: '/other' }, settled)).toBeNull();
    expect(settleWorktreeEligibilityForDisplay({ status: 'probing' }, { deviceId: 'd2', workingDir: '/repo' }, settled)).toBeNull();
  });

  it('settleWorktreeSourceBranchForDisplay:重探与偏好重拉期间保留同目标定论分支，切目标或确认不合格不泄漏', () => {
    const target = { deviceId: 'd1', workingDir: '/repo' };
    const settled = settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'eligible', baseRepo: '/repo', sourceBranch: 'feat/checkout' },
      sourceBranch: 'main',
      preferenceReady: true,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: true,
      previous: null,
    });
    expect(settled).toEqual({ target, sourceBranch: 'main' });

    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'probing' },
      sourceBranch: 'HEAD',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBe(settled);
    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'recovering' },
      sourceBranch: 'HEAD',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBe(settled);

    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'eligible', baseRepo: '/repo', sourceBranch: 'feat/checkout' },
      sourceBranch: 'feat/checkout',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBe(settled);

    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'eligible', baseRepo: '/repo', sourceBranch: 'feat/checkout' },
      sourceBranch: 'release',
      preferenceReady: true,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: true,
      previous: settled,
    })).toEqual({ target, sourceBranch: 'release' });
    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'eligible', baseRepo: '/repo', sourceBranch: 'feat/checkout' },
      sourceBranch: 'hotfix',
      preferenceReady: false,
      preferenceSaving: true,
      hasExplicitSelection: true,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toEqual({ target, sourceBranch: 'hotfix' });

    expect(settleWorktreeSourceBranchForDisplay({
      target: { deviceId: 'd1', workingDir: '/other' },
      eligibility: { status: 'probing' },
      sourceBranch: 'HEAD',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBeNull();
    expect(settleWorktreeSourceBranchForDisplay({
      target: { deviceId: 'd2', workingDir: '/repo' },
      eligibility: { status: 'probing' },
      sourceBranch: 'HEAD',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBeNull();
    expect(settleWorktreeSourceBranchForDisplay({
      target,
      eligibility: { status: 'ineligible', reason: 'notGitRepo' },
      sourceBranch: 'HEAD',
      preferenceReady: false,
      preferenceSaving: false,
      hasExplicitSelection: false,
      hasValidPreferenceSnapshot: false,
      previous: settled,
    })).toBeNull();
  });

  it('caption key 覆盖探测中 / 三种不合格原因 / 探测失败;eligible 无 caption', () => {
    expect(worktreeEligibilityCaptionKey({ status: 'probing' })).toBe('session.new.worktreeDetecting');
    expect(worktreeEligibilityCaptionKey({ status: 'recovering' })).toBe('session.new.worktreeRecovering');
    expect(worktreeEligibilityCaptionKey({ status: 'ineligible', reason: 'gitMissing' })).toBe('session.new.worktreeGitMissing');
    expect(worktreeEligibilityCaptionKey({ status: 'ineligible', reason: 'notGitRepo' })).toBe('session.new.worktreeNotGitRepo');
    expect(worktreeEligibilityCaptionKey({ status: 'ineligible', reason: 'alreadyInWorktree' })).toBe('session.new.worktreeAlreadyInWorktree');
    expect(worktreeEligibilityCaptionKey({ status: 'detect-failed' })).toBe('session.new.worktreeDetectFailed');
    expect(worktreeEligibilityCaptionKey(eligible)).toBeNull();
    expect(worktreeEligibilityCaptionKey({ status: 'unsupported' })).toBe('session.new.worktreeUnsupported');
  });
});

describe('shouldBlockNewSessionCreateForWorktree', () => {
  const eligible: NewSessionWorktreeEligibility = {
    status: 'eligible', baseRepo: '/repo', sourceBranch: 'main',
  };

  it('偏好写入在途时双向都阻止按旧 checkbox 镜像创建', () => {
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: false, eligibility: eligible, preferenceSaving: true,
    })).toBe(true);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: eligible, preferenceSaving: true,
    })).toBe(true);
  });

  it('对话工作区或尚未选项目目录时不受工作端 worktree 偏好阻塞', () => {
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: false,
      enabled: true,
      eligibility: { status: 'probing' },
      preferenceSaving: false,
    })).toBe(false);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: false,
      enabled: true,
      eligibility: { status: 'detect-failed' },
      preferenceSaving: true,
    })).toBe(false);
  });

  it('ON 时探测未定必须拦截，unsupported 也不能把显式选择静默降级成普通创建', () => {
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'probing' }, preferenceSaving: false,
    })).toBe(true);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'detect-failed' }, preferenceSaving: false,
    })).toBe(true);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: eligible, preferenceSaving: false,
    })).toBe(false);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: false, eligibility: { status: 'probing' }, preferenceSaving: false,
    })).toBe(false);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'unsupported' }, preferenceSaving: false,
    })).toBe(true);
  });

  it('确认不合格(ineligible)+ ON 放行普通会话——记忆只对合格目录生效(2026-08-07 裁决)', () => {
    for (const reason of ['gitMissing', 'notGitRepo', 'alreadyInWorktree'] as const) {
      expect(shouldBlockNewSessionCreateForWorktree({
        applicable: true,
        enabled: true,
        eligibility: { status: 'ineligible', reason },
        preferenceSaving: false,
      })).toBe(false);
    }
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true,
      enabled: true,
      eligibility: { status: 'ineligible', reason: 'notGitRepo' },
      preferenceSaving: true,
    })).toBe(false);
  });
});

describe('worktree 名与 create 入参', () => {
  it('suggest-name 非空取 trim;空/非字符串走合法 auto-* 兜底', () => {
    expect(normalizeSuggestedWorktreeName('  fix-login  ')).toBe('fix-login');
    expect(normalizeSuggestedWorktreeName('  auto-abc123  ')).toBe('auto-abc123');
    for (const value of ['', '   ', null, undefined, 42]) {
      const name = normalizeSuggestedWorktreeName(value, 1_750_000_000_000);
      expect(name).toMatch(/^auto-[a-z0-9]{1,6}$/);
      expect(name.length).toBeLessThanOrEqual(20);
    }
  });

  it('fallbackWorktreeName 使用时间戳 base36 后 6 位，可稳定复现', () => {
    const now = 1_750_000_000_000;
    expect(fallbackWorktreeName(now)).toBe(`auto-${now.toString(36).slice(-6)}`);
  });

  it('buildWorktreeCreateRequest 组装 sessionId + baseRepo + name + sourceBranch + recoveryKey', () => {
    expect(buildWorktreeCreateRequest({
      sessionId: 's-1',
      eligibility: { status: 'eligible', baseRepo: '/repo/root', sourceBranch: 'develop' },
      suggestedName: 'fix-login',
      recoveryKey: 'recovery-key-1234567890',
    })).toEqual({
      sessionId: 's-1',
      baseRepo: '/repo/root',
      name: 'fix-login',
      sourceBranch: 'develop',
      recoveryKey: 'recovery-key-1234567890',
    });
  });

  it('显式选择的源分支覆盖 detect-cwd 当前分支，且会 trim', () => {
    expect(buildWorktreeCreateRequest({
      sessionId: 's-1',
      eligibility: { status: 'eligible', baseRepo: '/repo/root', sourceBranch: 'main' },
      sourceBranch: '  feature/mobile  ',
      suggestedName: 'fix-login',
      recoveryKey: 'recovery-key-1234567890',
    }).sourceBranch).toBe('feature/mobile');
  });

  it('suggest-name 失败(null)时 create 入参使用旧 host 可接受的 auto-* 兜底名', () => {
    const request = buildWorktreeCreateRequest({
      sessionId: 's-1',
      eligibility: { status: 'eligible', baseRepo: '/repo/root', sourceBranch: 'main' },
      suggestedName: null,
      recoveryKey: 'recovery-key-1234567890',
      now: 1_750_000_000_000,
    });
    expect(request.name).toBe(fallbackWorktreeName(1_750_000_000_000));
  });

  it.each([
    ['production parser', parseWorktreeCreateResult],
    ['released copy the Host lifecycle tests replay', parseReleasedMobileWorktreeCreateResult],
  ] as const)('the %s only accepts complete request-matching worktree:create responses', (_label, parse) => {
    const request = {
      sessionId: 'session-1',
      baseRepo: '/repo',
      sourceBranch: 'main',
      recoveryKey: 'recovery-1',
    };
    const success = {
      ok: true as const,
      meta: {
        sessionId: 'session-1',
        name: 'goal',
        path: '/repo/.worktrees/goal',
        baseRepo: '/repo',
        branch: 'goal',
        sourceBranch: 'main',
        createdAt: '2026-08-05T00:00:00.000Z',
        recoveryKey: 'recovery-1',
      },
    };
    expect(parse(success, request)).toEqual(success);
    expect(parse({ ok: false, error: { kind: 'CONFLICT', message: 'exists' } }, request))
      .toEqual({ ok: false, error: { kind: 'CONFLICT', message: 'exists' } });
    for (const malformed of [
      null,
      {},
      { ok: false, error: { kind: 'CONFLICT' } },
      { ok: false, error: { kind: 'CONFLICT', message: 'exists' }, meta: success.meta },
      { ok: false, error: { kind: 'unknown', message: 'checkout failed' }, recoverable: true,
        meta: { ...success.meta, generation: 'kept', backgroundCheckoutPending: true } },
      { ok: true, meta: success.meta, error: { kind: 'CONFLICT', message: 'exists' } },
      { ...success, meta: { ...success.meta, path: '' } },
      { ...success, meta: { ...success.meta, sessionId: 'other' } },
      { ...success, meta: { ...success.meta, baseRepo: '/other' } },
      { ...success, meta: { ...success.meta, sourceBranch: 'develop' } },
      { ...success, meta: { ...success.meta, recoveryKey: undefined } },
      { ...success, meta: { ...success.meta, recoveryKey: 'other' } },
    ]) {
      expect(parse(malformed, request)).toBeNull();
    }
  });
});

describe('formatWorktreeCreateFailure', () => {
  it('仅 message;有 hint 时另起一行补充', () => {
    expect(formatWorktreeCreateFailure({ message: '分支已存在' })).toBe('分支已存在');
    expect(formatWorktreeCreateFailure({ message: '分支已存在 ', hint: ' 换个名字重试 ' }))
      .toBe('分支已存在\n换个名字重试');
    expect(formatWorktreeCreateFailure({ message: '失败', hint: '' })).toBe('失败');
  });
});

describe('deferred offline worktree queuing', () => {
  it('unblocks probing and recovering when allowDeferred is true while still blocking unsupported, detect-failed, and preferenceSaving', () => {
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'probing' }, preferenceSaving: false, allowDeferred: true,
    })).toBe(false);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'recovering' }, preferenceSaving: false, allowDeferred: true,
    })).toBe(false);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'unsupported' }, preferenceSaving: false, allowDeferred: true,
    })).toBe(true);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'detect-failed' }, preferenceSaving: false, allowDeferred: true,
    })).toBe(true);
    expect(shouldBlockNewSessionCreateForWorktree({
      applicable: true, enabled: true, eligibility: { status: 'recovering' }, preferenceSaving: true, allowDeferred: true,
    })).toBe(true);
  });

  it('classifies BACKPRESSURE and FILE_PEER_TIMEOUT errors as recovering', () => {
    expect(worktreeEligibilityFromError(new Error('[BACKPRESSURE] request expired before socket write within 10000ms')))
      .toEqual({ status: 'recovering' });
    expect(worktreeEligibilityFromError(Object.assign(new Error('peer timed out'), { code: 'FILE_PEER_TIMEOUT' })))
      .toEqual({ status: 'recovering' });
  });
});

describe('worktree source branch options', () => {
  const defaultRef = 'refs/remotes/origin/main';
  const featureRef = 'refs/remotes/upstream/feature/example';

  it('searches the remote display name and keeps the full ref distinct from a local branch', () => {
    const local = ['main', 'upstream/feature/example'];
    const groups = worktreeBranchGroups(local, defaultRef, [featureRef, defaultRef], 'UPSTREAM/feature');
    expect(groups).toEqual({
      count: 4, hasRemote: true, remoteBranches: [featureRef], localBranches: ['upstream/feature/example'],
    });
  });

  it('preserves the default and local choices on old hosts with either response shape', () => {
    expect(worktreeBranchGroups(['main'], defaultRef, undefined, '')).toEqual({
      count: 2, hasRemote: true, remoteBranches: [defaultRef], localBranches: ['main'],
    });
    expect(worktreeBranchGroups(['main'], undefined, undefined, '')).toEqual({
      count: 1, hasRemote: false, remoteBranches: [], localBranches: ['main'],
    });
  });
});
