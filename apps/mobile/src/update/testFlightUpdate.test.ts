import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { manualUpdateCheckMessage } from './manualUpdateCheck';
import {
  createTestFlightUpdateCoordinator,
  DEDICATED_TESTFLIGHT_VERSION,
  evaluateTestFlightUpdate,
  fetchTestFlightRelease,
  isAllowedTestFlightUrl,
  isDedicatedTestFlightBinary,
  parseTestFlightRelease,
  reconcileTestFlightManualOutcome,
  shouldCheckTestFlightUpdate,
  TESTFLIGHT_FALLBACK_URL,
  TESTFLIGHT_RESUME_COOLDOWN_MS,
} from './testFlightUpdate';

describe('shouldCheckTestFlightUpdate — strict isolation from CN/Global formal builds', () => {
  const baseValid = {
    platform: 'ios',
    isTestFlightBuild: true,
    isReviewMode: false,
    appBinaryVersion: DEDICATED_TESTFLIGHT_VERSION,
    cdnBaseUrl: 'https://hotfix.cindy.com.cn/cindy',
  };

  it('enables only for dedicated 0.999.0 iOS TestFlight builds', () => {
    expect(isDedicatedTestFlightBinary(baseValid)).toBe(true);
    expect(shouldCheckTestFlightUpdate(baseValid)).toBe(true);
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      cdnBaseUrl: 'https://hotfix.cindy.app/cindy',
    })).toBe(true);
  });

  it('stays strictly disabled on formal App Store builds (including Apple App Store Review sandbox)', () => {
    expect(isDedicatedTestFlightBinary({
      ...baseValid,
      isTestFlightBuild: false,
      appBinaryVersion: '0.1.47',
    })).toBe(false);
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      isTestFlightBuild: false,
      appBinaryVersion: '0.1.47',
    })).toBe(false);

    expect(isDedicatedTestFlightBinary({
      ...baseValid,
      isTestFlightBuild: true,
      appBinaryVersion: '0.1.47',
    })).toBe(false);
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      isTestFlightBuild: true,
      appBinaryVersion: '0.1.47',
    })).toBe(false);
  });

  it('stays disabled on Android, non-TestFlight iOS, review mode, or missing CDN base', () => {
    expect(isDedicatedTestFlightBinary({ ...baseValid, platform: 'android' })).toBe(false);
    expect(isDedicatedTestFlightBinary({ ...baseValid, isTestFlightBuild: false })).toBe(false);
    expect(isDedicatedTestFlightBinary({ ...baseValid, isReviewMode: true })).toBe(false);
    expect(shouldCheckTestFlightUpdate({ ...baseValid, platform: 'android' })).toBe(false);
    expect(shouldCheckTestFlightUpdate({ ...baseValid, isTestFlightBuild: false })).toBe(false);
    expect(shouldCheckTestFlightUpdate({ ...baseValid, isReviewMode: true })).toBe(false);
    expect(shouldCheckTestFlightUpdate({ ...baseValid, cdnBaseUrl: '' })).toBe(false);
  });
});

describe('URL whitelist and release parsing', () => {
  it('allows only official TestFlight public links and itms-beta scheme', () => {
    expect(isAllowedTestFlightUrl('https://testflight.apple.com/join/Nt5eWFqx')).toBe(true);
    expect(isAllowedTestFlightUrl('https://testflight.apple.com/join/xwNMmDSP')).toBe(true);
    expect(isAllowedTestFlightUrl('itms-beta://')).toBe(true);

    expect(isAllowedTestFlightUrl('itms-services://?action=download-manifest&url=https://hotfix.cindy.com.cn/x.plist')).toBe(false);
    expect(isAllowedTestFlightUrl('https://hotfix.cindy.com.cn/install.html')).toBe(false);
    expect(isAllowedTestFlightUrl('http://testflight.apple.com/join/Nt5eWFqx')).toBe(false);
  });

  it('falls back to itms-beta:// if testflightUrl is untrusted', () => {
    const parsed = parseTestFlightRelease({
      tfVersion: '0.999.0',
      buildNumber: '2026120401',
      testflightUrl: 'itms-services://evil',
    });
    expect(parsed?.testflightUrl).toBe(TESTFLIGHT_FALLBACK_URL);
  });

  it('parses optional runtimeVersion and minBuildNumber and rejects malformed minBuildNumber', () => {
    const parsed = parseTestFlightRelease({
      tfVersion: '0.999.0',
      buildNumber: '2026120901',
      runtimeVersion: 'ios-rt-2',
      minBuildNumber: '2026120501',
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
    });
    expect(parsed?.runtimeVersion).toBe('ios-rt-2');
    expect(parsed?.minBuildNumber).toBe('2026120501');

    expect(parseTestFlightRelease({
      tfVersion: '0.999.0',
      buildNumber: '2026120901',
      minBuildNumber: 'not-a-build',
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
    })).toBeNull();
  });
});

describe('evaluateTestFlightUpdate', () => {
  const sampleLatest = {
    tfVersion: '0.999.0',
    buildNumber: '2026120401',
    formalVersion: '0.1.47',
    testflightUrl: 'https://testflight.apple.com/join/xwNMmDSP',
    releaseNotes: '默认中文摘要',
    releaseNotesByLocale: {
      'zh-Hans': '中文更新摘要',
      'en-US': 'English release summary',
    },
  };

  it('prompts when remote buildNumber is strictly newer and selects matching locale notes', () => {
    const enEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: sampleLatest,
      locale: 'en',
    });
    expect(enEval.needsUpdate).toBe(true);
    expect(enEval.target?.buildNumber).toBe('2026120401');
    expect(enEval.target?.formalVersion).toBe('0.1.47');
    expect(enEval.target?.testflightUrl).toBe('https://testflight.apple.com/join/xwNMmDSP');
    expect(enEval.target?.releaseNotes).toBe('English release summary');

    const zhEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: sampleLatest,
      locale: 'zh-CN',
    });
    expect(zhEval.target?.releaseNotes).toBe('中文更新摘要');
  });

  it('prefers exact and script/region-matched locale notes before falling back', () => {
    const multiLocaleLatest = {
      ...sampleLatest,
      releaseNotesByLocale: {
        'zh-Hans': '简体更新摘要',
        'zh-Hant': '繁體更新摘要',
        'ja-JP': '日本語の更新内容',
        'pt-BR': 'Notas em português do Brasil',
        'pt-PT': 'Notas em português de Portugal',
        'en-US': 'English release summary',
      },
    };

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: multiLocaleLatest,
      locale: 'ja',
    }).target?.releaseNotes).toBe('日本語の更新内容');

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: multiLocaleLatest,
      locale: 'zh-TW',
    }).target?.releaseNotes).toBe('繁體更新摘要');

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: multiLocaleLatest,
      locale: 'zh-Hant-x-lzh',
    }).target?.releaseNotes).toBe('繁體更新摘要');

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: multiLocaleLatest,
      locale: 'pt-BR',
    }).target?.releaseNotes).toBe('Notas em português do Brasil');

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: multiLocaleLatest,
      locale: 'fr',
    }).target?.releaseNotes).toBe('English release summary');

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      latest: sampleLatest,
      locale: 'zh-TW',
    }).target?.releaseNotes).toBe('中文更新摘要');
  });

  it('does not prompt when current build is equal or newer (e.g. Beta App Review)', () => {
    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120401',
      latest: sampleLatest,
    }).needsUpdate).toBe(false);

    expect(evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120501',
      latest: sampleLatest,
    }).needsUpdate).toBe(false);
  });

  it('never prompts when currentVersion is a formal version (not 0.999.0)', () => {
    expect(evaluateTestFlightUpdate({
      currentVersion: '0.1.47',
      currentBuildNumber: '2026120202',
      latest: sampleLatest,
    }).needsUpdate).toBe(false);
  });

  it('classifies updates into silent, recommended, and forced tiers based on runtimeVersion and minBuildNumber', () => {
    const silentEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      currentRuntimeVersion: 'rt-1',
      latest: { ...sampleLatest, runtimeVersion: 'rt-1' },
    });
    expect(silentEval.needsUpdate).toBe(true);
    expect(silentEval.forced).toBe(false);
    expect(silentEval.tier).toBe('silent');
    expect(silentEval.nativeShellChanged).toBe(false);
    expect(silentEval.target?.nativeShellChanged).toBe(false);

    const nativeEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      currentRuntimeVersion: 'rt-1',
      latest: { ...sampleLatest, runtimeVersion: 'rt-2' },
    });
    expect(nativeEval.needsUpdate).toBe(true);
    expect(nativeEval.forced).toBe(false);
    expect(nativeEval.tier).toBe('recommended');
    expect(nativeEval.nativeShellChanged).toBe(true);
    expect(nativeEval.target?.nativeShellChanged).toBe(true);

    const legacyEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      currentRuntimeVersion: 'rt-1',
      latest: sampleLatest,
    });
    expect(legacyEval.tier).toBe('recommended');
    expect(legacyEval.nativeShellChanged).toBe(false);

    const forcedEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      currentRuntimeVersion: 'rt-1',
      latest: { ...sampleLatest, runtimeVersion: 'rt-1', minBuildNumber: '2026120301' },
    });
    expect(forcedEval.needsUpdate).toBe(true);
    expect(forcedEval.forced).toBe(true);
    expect(forcedEval.tier).toBe('forced');

    const unreachableMinEval = evaluateTestFlightUpdate({
      currentVersion: '0.999.0',
      currentBuildNumber: '2026120202',
      currentRuntimeVersion: 'rt-1',
      latest: { ...sampleLatest, minBuildNumber: '2026129999' },
    });
    expect(unreachableMinEval.forced).toBe(false);
    expect(unreachableMinEval.tier).toBe('recommended');
  });
});

describe('fetchTestFlightRelease & coordinator', () => {
  it('returns null on 404 and requests tf-release.json with cache-busting', async () => {
    let requestedUrl = '';
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      requestedUrl = String(url);
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    const res = await fetchTestFlightRelease('https://hotfix.cindy.com.cn/cindy/', 5000, fetchMock as typeof fetch);
    expect(res).toBeNull();
    expect(requestedUrl).toMatch(/^https:\/\/hotfix\.cindy\.com\.cn\/cindy\/mobile-ota\/ios\/tf-release\.json\?t=\d+$/);
  });

  it('does not auto-popup on startup/resume, persists dismissal across restarts, and still prompts on manual check or forced tier', async () => {
    let currentTime = 100_000;
    let remoteBuild = '2026120401';
    let remoteMinBuild: string | undefined;
    let persistedDismissed: string | null = null;
    const prompted: string[] = [];
    const forced: string[] = [];
    const states: Array<{ build: string | null; dismissed: string | null }> = [];
    let dismissLast: (() => void) | null = null;

    const makeCoordinator = () => createTestFlightUpdateCoordinator({
      enabled: true,
      fetchLatest: async () => ({
        tfVersion: '0.999.0',
        buildNumber: remoteBuild,
        runtimeVersion: 'rt-2',
        ...(remoteMinBuild ? { minBuildNumber: remoteMinBuild } : {}),
        testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      }),
      getCurrentVersion: () => '0.999.0',
      getCurrentBuildNumber: () => '2026120202',
      getCurrentRuntimeVersion: () => 'rt-1',
      getLocale: () => 'zh-CN',
      readDismissedBuildNumber: async () => persistedDismissed,
      writeDismissedBuildNumber: async (buildNumber) => {
        persistedDismissed = buildNumber;
        return true;
      },
      onStateChange: ({ evaluation, dismissedBuildNumber }) => {
        states.push({
          build: evaluation.target?.buildNumber ?? null,
          dismissed: dismissedBuildNumber,
        });
      },
      onForcedUpdate: (target) => {
        forced.push(target.buildNumber);
      },
      onUpdateAvailable: (target, markDismissed) => {
        prompted.push(target.buildNumber);
        dismissLast = markDismissed;
      },
      now: () => currentTime,
    });

    const coordinator = makeCoordinator();
    expect(await coordinator.runCheck('startup')).toBe('update-available');
    expect(prompted).toEqual([]);
    expect(states.at(-1)).toEqual({ build: '2026120401', dismissed: null });

    coordinator.markDismissed('2026120401');
    expect(persistedDismissed).toBe('2026120401');

    currentTime += 60_000;
    expect(await coordinator.runCheck('resume')).toBe('skipped');

    currentTime += TESTFLIGHT_RESUME_COOLDOWN_MS + 1000;
    expect(await coordinator.runCheck('resume')).toBe('up-to-date');
    expect(prompted).toEqual([]);

    const coldRestarted = makeCoordinator();
    expect(await coldRestarted.runCheck('startup')).toBe('up-to-date');
    expect(prompted).toEqual([]);
    expect(states.at(-1)).toEqual({ build: '2026120401', dismissed: '2026120401' });

    expect(await coldRestarted.runCheck('manual')).toBe('update-available');
    expect(prompted).toEqual(['2026120401']);
    dismissLast!();

    remoteBuild = '2026120501';
    currentTime += TESTFLIGHT_RESUME_COOLDOWN_MS + 1000;
    expect(await coldRestarted.runCheck('resume')).toBe('update-available');
    expect(prompted).toEqual(['2026120401']);
    expect(states.at(-1)).toEqual({ build: '2026120501', dismissed: '2026120401' });

    remoteMinBuild = '2026120400';
    currentTime += TESTFLIGHT_RESUME_COOLDOWN_MS + 1000;
    expect(await coldRestarted.runCheck('resume')).toBe('update-available');
    expect(forced).toEqual(['2026120501']);
  });

  it('shares an in-flight request across auto and manual checks and prompts only once when manual joins', async () => {
    let resolveFetch: ((value: unknown) => void) | null = null;
    const fetchLatest = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveFetch = resolve;
    }));
    const prompted: string[] = [];
    let dismissLast: (() => void) | null = null;

    const coordinator = createTestFlightUpdateCoordinator({
      enabled: true,
      fetchLatest,
      getCurrentVersion: () => '0.999.0',
      getCurrentBuildNumber: () => '2026120202',
      getLocale: () => 'zh-CN',
      onUpdateAvailable: (target, markDismissed) => {
        prompted.push(target.buildNumber);
        dismissLast = markDismissed;
      },
    });

    const autoPromise = coordinator.runCheck('startup', { isCurrent: () => true });
    const manualPromise = coordinator.runCheck('manual', { isCurrent: () => true });
    const secondManualPromise = coordinator.runCheck('manual', { isCurrent: () => true });
    const concurrentResumePromise = coordinator.runCheck('resume', { isCurrent: () => true });

    expect(fetchLatest).toHaveBeenCalledTimes(1);
    expect(await secondManualPromise).toBe('busy');
    expect(await concurrentResumePromise).toBe('busy');

    resolveFetch!({
      tfVersion: '0.999.0',
      buildNumber: '2026120401',
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
    });

    expect(await Promise.all([autoPromise, manualPromise])).toEqual([
      'update-available',
      'update-available',
    ]);
    expect(prompted).toEqual(['2026120401']);

    dismissLast!();
    const autoAfterDismiss = coordinator.runCheck('startup', { isCurrent: () => true });
    const manualAfterDismiss = coordinator.runCheck('manual', { isCurrent: () => true });
    expect(fetchLatest).toHaveBeenCalledTimes(2);
    resolveFetch!({
      tfVersion: '0.999.0',
      buildNumber: '2026120401',
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
    });
    expect(await Promise.all([autoAfterDismiss, manualAfterDismiss])).toEqual([
      'update-available',
      'update-available',
    ]);
    expect(prompted).toEqual(['2026120401', '2026120401']);
  });

  it('surfaces TestFlight pointer fetch failures (network/500/timeout) as checkFailed instead of up-to-date while not blocking JS OTA', async () => {
    const t = ((key: string) => key) as unknown as TFunction;

    const runWithFetch = async (fetchImpl: typeof fetch, timeoutMs = 5000) => {
      const coordinator = createTestFlightUpdateCoordinator({
        enabled: true,
        fetchLatest: () => fetchTestFlightRelease('https://hotfix.cindy.app/cindy', timeoutMs, fetchImpl),
        getCurrentVersion: () => '0.999.0',
        getCurrentBuildNumber: () => '2026120202',
        getLocale: () => 'zh-CN',
        onUpdateAvailable: vi.fn(),
      });
      return await coordinator.runCheck('manual');
    };

    const networkOutcome = await runWithFetch(
      vi.fn(async () => {
        throw new Error('network down');
      }) as typeof fetch,
    );
    expect(networkOutcome).toBe('error');

    const http500Outcome = await runWithFetch(
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) } as Response)) as typeof fetch,
    );
    expect(http500Outcome).toBe('error');

    vi.useFakeTimers();
    try {
      const timeoutPromise = runWithFetch(
        vi.fn((_url, init) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch,
        50,
      );
      await vi.advanceTimersByTimeAsync(60);
      expect(await timeoutPromise).toBe('error');
    } finally {
      vi.useRealTimers();
    }

    const reconciledUpToDate = reconcileTestFlightManualOutcome(networkOutcome, { kind: 'up-to-date' });
    expect(reconciledUpToDate).toEqual({ kind: 'error', reason: 'testflight-check' });
    expect(manualUpdateCheckMessage(reconciledUpToDate, { isTestFlightBuild: true, t }))
      .toBe('settings.version.checkFailed');

    const reconciledUnavailable = reconcileTestFlightManualOutcome(http500Outcome, { kind: 'ota-unavailable' });
    expect(reconciledUnavailable).toEqual({ kind: 'error', reason: 'testflight-check' });
    expect(manualUpdateCheckMessage(reconciledUnavailable, { isTestFlightBuild: true, t }))
      .toBe('settings.version.checkFailed');

    expect(reconcileTestFlightManualOutcome(networkOutcome, { kind: 'reloading' }))
      .toEqual({ kind: 'reloading' });
    expect(reconcileTestFlightManualOutcome(networkOutcome, { kind: 'restart-required' }))
      .toEqual({ kind: 'restart-required' });

    const normalUpToDate = reconcileTestFlightManualOutcome('up-to-date', { kind: 'up-to-date' });
    expect(manualUpdateCheckMessage(normalUpToDate, { isTestFlightBuild: true, t }))
      .toBe('settings.version.testFlightNoContentUpdate');
  });

  it('is a complete no-op when disabled', async () => {
    const fetchLatest = vi.fn(async () => ({}));
    const coordinator = createTestFlightUpdateCoordinator({
      enabled: false,
      fetchLatest,
      getCurrentVersion: () => '0.1.47',
      getCurrentBuildNumber: () => '2026120202',
      getLocale: () => 'zh-CN',
      onUpdateAvailable: vi.fn(),
    });
    expect(await coordinator.runCheck('startup')).toBe('skipped');
    expect(await coordinator.runCheck('resume')).toBe('skipped');
    expect(await coordinator.runCheck('manual')).toBe('skipped');
    expect(fetchLatest).not.toHaveBeenCalled();
  });
});
