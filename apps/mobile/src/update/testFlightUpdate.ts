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
