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

import type { ManualUpdateCheckOutcome } from './manualUpdateCheck';

export const DEDICATED_TESTFLIGHT_VERSION = '0.999.0';
export const TESTFLIGHT_FALLBACK_URL = 'itms-beta://';
export const TESTFLIGHT_RESUME_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 8000;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;
const ALLOWED_TESTFLIGHT_JOIN_URL_PATTERN = /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9_-]+(?:[/?#].*)?$/;
const ALLOWED_TESTFLIGHT_SCHEME_PATTERN = /^itms-beta:\/\//i;

export interface DedicatedTestFlightIdentityInput {
  platform: string;
  isTestFlightBuild: boolean;
  isReviewMode: boolean;
  appBinaryVersion: string;
}

export interface TestFlightGateInput extends DedicatedTestFlightIdentityInput {
  cdnBaseUrl: string;
}

export interface TestFlightReleaseRecord {
  tfVersion: string;
  buildNumber: string;
  formalVersion?: string;
  noticeVersion?: string;
  testflightUrl: string;
  releaseNotes?: string;
  releaseNotesByLocale?: Record<string, string>;
}

export interface TestFlightUpdateTarget {
  tfVersion: string;
  buildNumber: string;
  formalVersion?: string;
  noticeVersion?: string;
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
 * 仅对专用 0.999.0 iOS TestFlight 构建放行。
 * Apple 正式包送审时 StoreKit 也会返回 sandbox(isTestFlightBuild=true),
 * 必须额外校验 platform === 'ios'、!isReviewMode 与 appBinaryVersion === '0.999.0'
 * 才能彻底隔离 CN / Global 正式包与苹果审核机。
 */
export function isDedicatedTestFlightBinary({
  platform,
  isTestFlightBuild,
  isReviewMode,
  appBinaryVersion,
}: DedicatedTestFlightIdentityInput): boolean {
  return (
    platform === 'ios'
    && isTestFlightBuild === true
    && !isReviewMode
    && String(appBinaryVersion ?? '').trim() === DEDICATED_TESTFLIGHT_VERSION
  );
}

export function shouldCheckTestFlightUpdate({
  platform,
  isTestFlightBuild,
  isReviewMode,
  appBinaryVersion,
  cdnBaseUrl,
}: TestFlightGateInput): boolean {
  return (
    isDedicatedTestFlightBinary({
      platform,
      isTestFlightBuild,
      isReviewMode,
      appBinaryVersion,
    })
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
  if (typeof v.noticeVersion === 'string' && SEMVER_PATTERN.test(v.noticeVersion.trim())) {
    record.noticeVersion = v.noticeVersion.trim();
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
    const normalizedEntries = new Map<string, string>();
    for (const [key, value] of Object.entries(byLocale)) {
      const normalizedKey = key.trim().replace(/_/g, '-').toLowerCase();
      if (normalizedKey && value && !normalizedEntries.has(normalizedKey)) {
        normalizedEntries.set(normalizedKey, value);
      }
    }

    const normalized = locale.trim().replace(/_/g, '-').toLowerCase();
    const parts = normalized ? normalized.split('-').filter(Boolean) : [];
    const primaryLang = parts[0] ?? '';
    const candidates: string[] = [];
    const pushCandidate = (tag: string) => {
      if (tag && !candidates.includes(tag)) {
        candidates.push(tag);
      }
    };

    if (normalized) {
      pushCandidate(normalized);
      if (primaryLang === 'zh') {
        const isTraditional = parts.includes('hant')
          || parts.includes('tw')
          || parts.includes('hk')
          || parts.includes('mo');
        if (isTraditional) {
          pushCandidate('zh-hant');
          pushCandidate('zh-tw');
          pushCandidate('zh-hk');
          pushCandidate('zh-hans');
          pushCandidate('zh-cn');
          pushCandidate('zh');
        } else {
          pushCandidate('zh-hans');
          pushCandidate('zh-cn');
          pushCandidate('zh');
          pushCandidate('zh-hant');
          pushCandidate('zh-tw');
        }
      } else {
        if (parts.length > 1) {
          pushCandidate(parts.slice(0, 2).join('-'));
        }
        pushCandidate(primaryLang);
      }
    }

    for (const key of candidates) {
      const hit = normalizedEntries.get(key);
      if (hit) return hit;
    }

    // 非中文语种支持基础语言标签匹配地区变体（如当前语言 ja 匹配 releaseNotesByLocale 中的 ja-JP）
    if (primaryLang && primaryLang !== 'zh') {
      const prefix = `${primaryLang}-`;
      for (const [key, value] of normalizedEntries.entries()) {
        if (key.startsWith(prefix)) {
          return value;
        }
      }
    }

    const fallbacks = primaryLang === 'zh'
      ? ['zh-hans', 'zh-cn', 'zh', 'en-us', 'en']
      : ['en-us', 'en', 'zh-hans', 'zh-cn', 'zh'];
    for (const key of fallbacks) {
      const hit = normalizedEntries.get(key);
      if (hit) return hit;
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
      ...(record.noticeVersion ? { noticeVersion: record.noticeVersion } : {}),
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

export interface TestFlightRunCheckOptions {
  isCurrent?: () => boolean;
}

interface InFlightTestFlightCheck {
  hasManual: boolean;
  autoIsCurrent: (() => boolean) | null;
  manualIsCurrent: (() => boolean) | null;
  promise: Promise<TestFlightCheckOutcome>;
}

/**
 * 协调启动/前台恢复/设置页手动检查，负责并发请求复用与去重、30 分钟恢复节流与同构建号「稍后」防打扰。
 */
export function createTestFlightUpdateCoordinator(deps: TestFlightCoordinatorDeps) {
  let inFlight: InFlightTestFlightCheck | null = null;
  let lastCheckAt = 0;
  let dismissedBuildNumber = '';
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = deps.cooldownMs ?? TESTFLIGHT_RESUME_COOLDOWN_MS;
  const defaultIsCurrent = deps.isCurrent ?? (() => true);

  async function runCheck(
    mode: 'startup' | 'resume' | 'manual',
    options?: TestFlightRunCheckOptions,
  ): Promise<TestFlightCheckOutcome> {
    if (!deps.enabled) return 'skipped';

    const callerIsCurrent = options?.isCurrent ?? defaultIsCurrent;

    if (inFlight) {
      if (mode !== 'manual' || inFlight.hasManual) {
        return 'busy';
      }
      // 自动检查进行中时收到设置页手动检查：复用同一请求并只弹窗一次，避免双请求双弹窗。
      inFlight.hasManual = true;
      inFlight.manualIsCurrent = callerIsCurrent;
      return inFlight.promise;
    }

    if (mode === 'resume' && lastCheckAt > 0 && now() - lastCheckAt < cooldownMs) {
      return 'skipped';
    }

    lastCheckAt = now();
    const batch: InFlightTestFlightCheck = {
      hasManual: mode === 'manual',
      autoIsCurrent: mode === 'manual' ? null : callerIsCurrent,
      manualIsCurrent: mode === 'manual' ? callerIsCurrent : null,
      promise: Promise.resolve('skipped'),
    };

    const promise = (async (): Promise<TestFlightCheckOutcome> => {
      try {
        const latest = await deps.fetchLatest();
        const manualActive = batch.hasManual && (batch.manualIsCurrent?.() ?? true);
        const autoActive = batch.autoIsCurrent !== null && batch.autoIsCurrent();
        if (!manualActive && !autoActive) return 'skipped';

        const evaluation = evaluateTestFlightUpdate({
          currentVersion: deps.getCurrentVersion(),
          currentBuildNumber: deps.getCurrentBuildNumber(),
          latest,
          locale: deps.getLocale(),
        });
        if (!evaluation.needsUpdate || !evaluation.target) {
          return 'up-to-date';
        }
        if (!manualActive && dismissedBuildNumber === evaluation.target.buildNumber) {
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
        if (inFlight === batch) {
          inFlight = null;
        }
      }
    })();

    batch.promise = promise;
    inFlight = batch;
    return promise;
  }

  return {
    runCheck,
    getDismissedBuildNumber: () => dismissedBuildNumber,
  };
}

/**
 * 合并手动检查路径中 TestFlight 指针检查与后续 JS OTA 检查的结果：
 * - TF 拉取失败时不阻断后续 JS OTA 检查（若确实存在 JS 热更，允许继续下载/重启）；
 * - 若后续 JS OTA 返回「无更新 / 不可用」，不得把 TF 拉取失败吞成「已是最新」，
 *   须按本目录「连不上 ≠ 无更新」合同向设置页返回失败结果。
 */
export function reconcileTestFlightManualOutcome(
  tfOutcome: TestFlightCheckOutcome,
  manualOutcome: ManualUpdateCheckOutcome,
): ManualUpdateCheckOutcome {
  if (
    tfOutcome === 'error'
    && (manualOutcome.kind === 'up-to-date' || manualOutcome.kind === 'ota-unavailable')
  ) {
    return { kind: 'error', reason: 'testflight-check' };
  }
  return manualOutcome;
}
