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
    // Production App Store build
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

    // CRITICAL: Apple App Store Review runs formal 0.1.xx builds in StoreKit sandbox (isTestFlightBuild=true)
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

    // When Traditional Chinese notes are absent, zh-TW falls back to zh-Hans before en-US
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

  it('suppresses repeat prompts after dismiss for same build, respects resume cooldown, and prompts on newer build or manual check', async () => {
    let currentTime = 100_000;
    let remoteBuild = '2026120401';
    const prompted: string[] = [];
    let dismissLast: (() => void) | null = null;

    const coordinator = createTestFlightUpdateCoordinator({
      enabled: true,
      fetchLatest: async () => ({
        tfVersion: '0.999.0',
        buildNumber: remoteBuild,
        testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      }),
      getCurrentVersion: () => '0.999.0',
      getCurrentBuildNumber: () => '2026120202',
      getLocale: () => 'zh-CN',
      onUpdateAvailable: (target, markDismissed) => {
        prompted.push(target.buildNumber);
        dismissLast = markDismissed;
      },
      now: () => currentTime,
    });

    // 1. Startup check alerts and user taps Later
    expect(await coordinator.runCheck('startup')).toBe('update-available');
    expect(prompted).toEqual(['2026120401']);
    dismissLast!();

    // 2. Resume within cooldown is skipped
    currentTime += 60_000;
    expect(await coordinator.runCheck('resume')).toBe('skipped');

    // 3. Resume after cooldown does NOT re-alert for dismissed build
    currentTime += TESTFLIGHT_RESUME_COOLDOWN_MS + 1000;
    expect(await coordinator.runCheck('resume')).toBe('up-to-date');
    expect(prompted).toEqual(['2026120401']);

    // 4. Manual check in Settings ALWAYS alerts even if previously dismissed
    expect(await coordinator.runCheck('manual')).toBe('update-available');
    expect(prompted).toEqual(['2026120401', '2026120401']);

    // 5. Newer build published later alerts again on resume
    remoteBuild = '2026120501';
    currentTime += TESTFLIGHT_RESUME_COOLDOWN_MS + 1000;
    expect(await coordinator.runCheck('resume')).toBe('update-available');
    expect(prompted).toEqual(['2026120401', '2026120401', '2026120501']);
  });

  it('shares an in-flight request across auto and manual checks and prompts only once', async () => {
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

    // Dismissing the shared prompt suppresses subsequent auto checks, while a concurrent
    // manual check joining an in-flight auto check still prompts once.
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

    // 1. Network rejection
    const networkOutcome = await runWithFetch(
      vi.fn(async () => {
        throw new Error('network down');
      }) as typeof fetch,
    );
    expect(networkOutcome).toBe('error');

    // 2. HTTP 500
    const http500Outcome = await runWithFetch(
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) } as Response)) as typeof fetch,
    );
    expect(http500Outcome).toBe('error');

    // 3. Timeout abort (deterministic with fake timers)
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

    // Reconciling TF failure with up-to-date / ota-unavailable surfaces checkFailed (never "no content update")
    const reconciledUpToDate = reconcileTestFlightManualOutcome(networkOutcome, { kind: 'up-to-date' });
    expect(reconciledUpToDate).toEqual({ kind: 'error', reason: 'testflight-check' });
    expect(manualUpdateCheckMessage(reconciledUpToDate, { isTestFlightBuild: true, t }))
      .toBe('settings.version.checkFailed');

    const reconciledUnavailable = reconcileTestFlightManualOutcome(http500Outcome, { kind: 'ota-unavailable' });
    expect(reconciledUnavailable).toEqual({ kind: 'error', reason: 'testflight-check' });
    expect(manualUpdateCheckMessage(reconciledUnavailable, { isTestFlightBuild: true, t }))
      .toBe('settings.version.checkFailed');

    // TF failure does NOT block a real JS OTA update result
    expect(reconcileTestFlightManualOutcome(networkOutcome, { kind: 'reloading' }))
      .toEqual({ kind: 'reloading' });
    expect(reconcileTestFlightManualOutcome(networkOutcome, { kind: 'restart-required' }))
      .toEqual({ kind: 'restart-required' });

    // Normal up-to-date TF check still shows testFlightNoContentUpdate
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
