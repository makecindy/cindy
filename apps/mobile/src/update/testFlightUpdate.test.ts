import { describe, expect, it, vi } from 'vitest';
import {
  createTestFlightUpdateCoordinator,
  DEDICATED_TESTFLIGHT_VERSION,
  evaluateTestFlightUpdate,
  fetchTestFlightRelease,
  isAllowedTestFlightUrl,
  parseTestFlightRelease,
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
    expect(shouldCheckTestFlightUpdate(baseValid)).toBe(true);
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      cdnBaseUrl: 'https://hotfix.cindy.app/cindy',
    })).toBe(true);
  });

  it('stays strictly disabled on formal App Store builds (including Apple App Store Review sandbox)', () => {
    // Production App Store build
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      isTestFlightBuild: false,
      appBinaryVersion: '0.1.47',
    })).toBe(false);

    // CRITICAL: Apple App Store Review runs formal 0.1.xx builds in StoreKit sandbox (isTestFlightBuild=true)
    expect(shouldCheckTestFlightUpdate({
      ...baseValid,
      isTestFlightBuild: true,
      appBinaryVersion: '0.1.47',
    })).toBe(false);
  });

  it('stays disabled on Android, non-TestFlight iOS, review mode, or missing CDN base', () => {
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
