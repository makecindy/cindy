// TestFlight 专用外测包(0.999.0)应用内更新检测纯逻辑。
//
// 安全与隔离边界(绝对不影响 CN / Global 正式包):
// 1. 三重硬门控: 仅当 platform === 'ios' && isTestFlightBuild === true && !isReviewMode
//    && appBinaryVersion === '0.999.0' 时才启用。
//    - 正式 App Store 包(含 Apple 审核沙盒环境, StoreKit 也会报 sandbox!) 版本号均为 0.1.xx,
//      在门控入口直接返回 false, 0 网络请求、0 监听器、0 弹窗。
// 2. 独立 CDN 指针: 只读 `${cdnBaseUrl}/mobile-ota/ios/tf-release.json`, 不触碰任何正式
//    release.json / beta-release.json / canary-release.json。
// 3. 白名单跳转: 只允许官方 TestFlight 链接 (https://testflight.apple.com/join/... 或 itms-beta://),
//    拒绝任何企业签 itms-services:// 或三方域名, 绝不触发强更阻断屏。

export const DEDICATED_TESTFLIGHT_VERSION = '0.999.0';
export const TESTFLIGHT_FALLBACK_URL = 'itms-beta://';
export const TESTFLIGHT_RESUME_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 8000;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;
const ALLOWED_TESTFLIGHT_JOIN_URL_PATTERN = /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9_-]+(?:[/?#].*)?$/;
const ALLOWED_TESTFLIGHT_SCHEME_PATTERN = /^itms-beta:\/\//i;

export interface TestFlightGateInput {
  platform: string;
  isTestFlightBuild: boolean;
  isReviewMode: boolean;
  appBinaryVersion: string;
  cdnBaseUrl: string;
}

export interface TestFlightReleaseRecord {
  tfVersion: string;
  buildNumber: string;
  formalVersion?: string;
  testflightUrl: string;
  releaseNotes?: string;
  releaseNotesByLocale?: Record<string, string>;
}

export interface TestFlightUpdateTarget {
  tfVersion: string;
  buildNumber: string;
  formalVersion?: string;
  testflightUrl: string;
  releaseNotes?: string;
}

export interface TestFlightUpdateEvaluation {
  needsUpdate: boolean;
  target: TestFlightUpdateTarget | null;
}

const NO_TF_UPDATE: TestFlightUpdateEvaluation = {
  needsUpdate: false,
  target: null,
};

/**
 * 仅对专用 0.999.0 TestFlight 构建放行。
 * Apple 正式包送审时 StoreKit 也会返回 sandbox(isTestFlightBuild=true),
 * 必须额外校验 appBinaryVersion === '0.999.0' 才能彻底隔离正式包与苹果审核机。
 */
export function shouldCheckTestFlightUpdate({
  platform,
  isTestFlightBuild,
  isReviewMode,
  appBinaryVersion,
  cdnBaseUrl,
}: TestFlightGateInput): boolean {
  return (
    platform === 'ios'
    && isTestFlightBuild === true
    && !isReviewMode
    && String(appBinaryVersion ?? '').trim() === DEDICATED_TESTFLIGHT_VERSION
    && String(cdnBaseUrl ?? '').trim() !== ''
  );
}

export function isAllowedTestFlightUrl(url: string): boolean {
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return false;
  return (
    ALLOWED_TESTFLIGHT_JOIN_URL_PATTERN.test(trimmed)
    || ALLOWED_TESTFLIGHT_SCHEME_PATTERN.test(trimmed)
  );
}

export function parseTestFlightRelease(raw: unknown): TestFlightReleaseRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  const tfVersion = typeof v.tfVersion === 'string' ? v.tfVersion.trim() : '';
  const buildNumber = typeof v.buildNumber === 'string' ? v.buildNumber.trim() : '';
  if (!SEMVER_PATTERN.test(tfVersion) || !DIGITS_ONLY_PATTERN.test(buildNumber)) {
    return null;
  }

  const rawUrl = typeof v.testflightUrl === 'string' ? v.testflightUrl.trim() : '';
  const testflightUrl = isAllowedTestFlightUrl(rawUrl) ? rawUrl : TESTFLIGHT_FALLBACK_URL;

  const record: TestFlightReleaseRecord = {
    tfVersion,
    buildNumber,
    testflightUrl,
  };
  if (typeof v.formalVersion === 'string' && v.formalVersion.trim()) {
    record.formalVersion = v.formalVersion.trim();
  }
  if (typeof v.releaseNotes === 'string' && v.releaseNotes.trim()) {
    record.releaseNotes = v.releaseNotes.trim();
  }
  if (v.releaseNotesByLocale && typeof v.releaseNotesByLocale === 'object') {
    const cleaned: Record<string, string> = {};
    for (const [key, val] of Object.entries(v.releaseNotesByLocale as Record<string, unknown>)) {
      if (typeof val === 'string' && val.trim()) {
        cleaned[key] = val.trim();
      }
    }
    if (Object.keys(cleaned).length > 0) {
      record.releaseNotesByLocale = cleaned;
    }
  }
  return record;
}

export function pickTestFlightReleaseNotes(
  record: TestFlightReleaseRecord,
  locale = '',
): string | undefined {
  const byLocale = record.releaseNotesByLocale;
  if (byLocale) {
    const normalized = locale.trim().toLowerCase();
    const candidates = normalized.startsWith('zh')
      ? ['zh-Hans', 'zh-CN', 'zh', 'en-US', 'en']
      : ['en-US', 'en', 'zh-Hans', 'zh-CN'];
    for (const key of candidates) {
      if (byLocale[key]) return byLocale[key];
    }
  }
  return record.releaseNotes;
}

export function evaluateTestFlightUpdate({
  currentVersion,
  currentBuildNumber,
  latest,
  locale = '',
}: {
  currentVersion: string | null | undefined;
  currentBuildNumber: string | null | undefined;
  latest: unknown;
  locale?: string;
}): TestFlightUpdateEvaluation {
  const version = String(currentVersion ?? '').trim();
  if (version !== DEDICATED_TESTFLIGHT_VERSION) return NO_TF_UPDATE;

  const currentBuild = String(currentBuildNumber ?? '').trim();
  if (!DIGITS_ONLY_PATTERN.test(currentBuild)) return NO_TF_UPDATE;

  const record = parseTestFlightRelease(latest);
  if (!record) return NO_TF_UPDATE;
  if (record.tfVersion !== version) return NO_TF_UPDATE;

  if (BigInt(record.buildNumber) <= BigInt(currentBuild)) {
    return NO_TF_UPDATE;
  }

  const releaseNotes = pickTestFlightReleaseNotes(record, locale);
  return {
    needsUpdate: true,
    target: {
      tfVersion: record.tfVersion,
      buildNumber: record.buildNumber,
      ...(record.formalVersion ? { formalVersion: record.formalVersion } : {}),
      testflightUrl: record.testflightUrl,
      ...(releaseNotes ? { releaseNotes } : {}),
    },
  };
}

export async function fetchTestFlightRelease(
  cdnBaseUrl: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown | null> {
  const base = String(cdnBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/mobile-ota/ios/tf-release.json?t=${Date.now()}`, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`tf-release.json HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export type TestFlightCheckOutcome =
  | 'skipped'
  | 'busy'
  | 'up-to-date'
  | 'update-available'
  | 'error';

export interface TestFlightCoordinatorDeps {
  enabled: boolean;
  fetchLatest: () => Promise<unknown | null>;
  getCurrentVersion: () => string | null;
  getCurrentBuildNumber: () => string | null;
  getLocale: () => string;
  onUpdateAvailable: (target: TestFlightUpdateTarget, markDismissed: () => void) => void;
  now?: () => number;
  cooldownMs?: number;
  isCurrent?: () => boolean;
}

/**
 * 协调启动/前台恢复/设置页手动检查，负责并发去重、30 分钟恢复节流与同构建号「稍后」防打扰。
 */
export function createTestFlightUpdateCoordinator(deps: TestFlightCoordinatorDeps) {
  let inFlight = false;
  let lastAutoCheckAt = 0;
  let dismissedBuildNumber = '';
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = deps.cooldownMs ?? TESTFLIGHT_RESUME_COOLDOWN_MS;
  const isCurrent = deps.isCurrent ?? (() => true);

  async function runCheck(mode: 'startup' | 'resume' | 'manual'): Promise<TestFlightCheckOutcome> {
    if (!deps.enabled) return 'skipped';
    if (inFlight) return 'busy';

    if (mode === 'resume' && lastAutoCheckAt > 0 && now() - lastAutoCheckAt < cooldownMs) {
      return 'skipped';
    }

    inFlight = true;
    if (mode !== 'manual') {
      lastAutoCheckAt = now();
    }
    try {
      const latest = await deps.fetchLatest();
      if (!isCurrent()) return 'skipped';
      const evaluation = evaluateTestFlightUpdate({
        currentVersion: deps.getCurrentVersion(),
        currentBuildNumber: deps.getCurrentBuildNumber(),
        latest,
        locale: deps.getLocale(),
      });
      if (!evaluation.needsUpdate || !evaluation.target) {
        return 'up-to-date';
      }
      if (mode !== 'manual' && dismissedBuildNumber === evaluation.target.buildNumber) {
        return 'up-to-date';
      }
      const target = evaluation.target;
      deps.onUpdateAvailable(target, () => {
        dismissedBuildNumber = target.buildNumber;
      });
      return 'update-available';
    } catch {
      return 'error';
    } finally {
      inFlight = false;
    }
  }

  return {
    runCheck,
    getDismissedBuildNumber: () => dismissedBuildNumber,
  };
}
